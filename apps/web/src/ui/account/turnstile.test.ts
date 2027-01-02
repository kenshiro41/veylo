import { createElement } from "react";
import { flushSync } from "react-dom";
import { type Root, createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import TurnstileChallenge from "@/ui/account/turnstile.client";
import { Dialog } from "@/ui/primitives/dialog.client";
import { api } from "@veylo/api-client";
import { jsonBody, routeFetch } from "../../../../../tests/fixtures/http";
import { mountChallenge } from "./turnstile-frame.client";
import css from "@/styles.css?inline";
let root: Root;
let stylesheet: HTMLStyleElement;
let container: HTMLDivElement;
async function widget() {
  const frame = await vi.waitFor(() => {
    const element = document.querySelector('iframe[title="安全確認（Cloudflare Turnstile）"]');
    if (!(element instanceof HTMLIFrameElement)) throw new Error("missing challenge");
    return element;
  });
  const url = new URL(frame.src);
  const params = new URLSearchParams(url.hash.slice(1));
  const id = params.get("id");
  const source = frame.contentWindow;
  const send = (token: unknown, overrides: MessageEventInit = {}) =>
    window.dispatchEvent(
      new MessageEvent("message", {
        origin: url.origin,
        source,
        data: { id, token },
        ...overrides,
      }),
    );
  return { frame, params, send, id };
}
beforeEach(() => {
  stylesheet = document.createElement("style");
  stylesheet.textContent = css;
  document.head.append(stylesheet);
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  flushSync(() => root.render(createElement(TurnstileChallenge)));
});
afterEach(() => {
  flushSync(() => root.unmount());
  container.remove();
  stylesheet.remove();
  vi.unstubAllGlobals();
});
it("shares one verification between concurrent cloud requests and removes the widget", async () => {
  const verifyBodies: unknown[] = [];
  const fetch = createTurnstileVerifyFetch(verifyBodies);
  vi.stubGlobal("fetch", fetch);
  const pending = Promise.all([api.v1.turnstile.status(), api.v1.turnstile.status()]);
  const { frame, params, send, id } = await widget();
  expect(params.get("sitekey")).toBe("sitekey");
  expect(params.get("size")).toBe("normal");
  send("forged", { origin: location.origin });
  send("forged", { source: window });
  send("forged", { data: { id: "obsolete", token: "token" } });
  send("forged", { data: { id, token: "token", extra: true } });
  for (const invalid of ["", "x".repeat(2049), 1, {}]) send(invalid);
  expect(fetch).toHaveBeenCalledTimes(2);
  send("token");
  send("duplicate");
  await expect(pending).resolves.toStrictEqual([undefined, undefined]);
  expect(verifyBodies).toStrictEqual([{ token: "token" }]);
  expect(frame.isConnected).toBe(false);
  expect(fetch).toHaveBeenCalledTimes(5);
});
it("allows cancelling the verification without retrying the protected request", async () => {
  const fetch = vi.fn(async () =>
    Response.json({ error: "TURNSTILE_REQUIRED", sitekey: "sitekey" }, { status: 403 }),
  );
  vi.stubGlobal("fetch", fetch);
  const rejected = expect(api.v1.turnstile.status()).rejects.toThrow("中止");
  await widget();
  await page.getByRole("button", { name: "閉じる", exact: true }).click();
  await rejected;
  expect(fetch).toHaveBeenCalledTimes(1);
});
it.for([
  {
    dismiss: "click",
    triggerDismiss: async (cancel: ReturnType<typeof page.getByRole>) => cancel.click(),
  },
  {
    dismiss: "Escape",
    triggerDismiss: async () => userEvent.keyboard("{Escape}"),
  },
])(
  "dismisses a safety challenge over an existing dialog using $dismiss and returns focus",
  async ({ triggerDismiss }) => {
    const action = vi.fn();
    const close = vi.fn();
    flushSync(() =>
      root.render(
        createElement(
          TurnstileChallenge,
          null,
          createElement(
            Dialog,
            { title: "設定", close },
            createElement("button", { onClick: action }, "設定を変更"),
          ),
        ),
      ),
    );
    const trigger = page.getByRole("button", { name: "設定を変更" });
    await trigger.click();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json({ error: "TURNSTILE_REQUIRED", sitekey: "sitekey" }, { status: 403 }),
      ),
    );
    const rejected = expect(api.v1.turnstile.status()).rejects.toThrow("中止");
    const challenge = page.getByRole("dialog", { name: "安全確認" });
    await expect.element(challenge).toBeVisible();
    const cancel = challenge.getByRole("button", { name: "安全確認を中止", exact: true });
    await expect.element(cancel).toBeVisible();
    await userEvent.keyboard("{Tab}");
    expect(challenge.element().contains(document.activeElement)).toBe(true);
    await userEvent.keyboard("{Shift>}{Tab}{/Shift}");
    expect(challenge.element().contains(document.activeElement)).toBe(true);
    await triggerDismiss(cancel);
    await rejected;
    await expect.element(challenge).not.toBeInTheDocument();
    expect(close).not.toHaveBeenCalled();
    await expect.element(trigger).toHaveFocus();
    await trigger.click();
    expect(action).toHaveBeenCalledTimes(2);
  },
);
it("rejects widget errors and unsuccessful server validation", async () => {
  const fetch = createTurnstileInvalidFetch();
  vi.stubGlobal("fetch", fetch);
  const first = expect(api.v1.turnstile.status()).rejects.toThrow("失敗");
  const old = await widget();
  old.send(null);
  await first;
  const second = expect(api.v1.turnstile.status()).rejects.toThrow("安全確認に失敗");
  const current = await widget();
  expect(current.id).not.toBe(old.id);
  old.send("obsolete");
  current.send("invalid");
  await second;
  expect(fetch).toHaveBeenCalledTimes(3);
});
it("rejects an unresponsive frame and detaches it before any late reply", async () => {
  const challenge = {
    sitekey: "test",
    signal: new AbortController().signal,
    reject: vi.fn(),
    submit: vi.fn(),
    cancel: vi.fn(),
  };
  vi.useFakeTimers();
  try {
    const dispose = mountChallenge(container, challenge, true);
    const frame = await widget();
    vi.advanceTimersByTime(120000);
    expect(frame.frame.isConnected).toBe(false);
    expect(challenge.reject).toHaveBeenCalledTimes(1);
    frame.send("late");
    expect(challenge.submit).not.toHaveBeenCalled();
    dispose();
  } finally {
    vi.useRealTimers();
  }
});

const turnstileRequiredResponse = () =>
  Response.json({ error: "TURNSTILE_REQUIRED", sitekey: "sitekey" }, { status: 403 });

function createTurnstileVerifyFetch(verifyBodies: unknown[]) {
  let fallback = turnstileRequiredResponse;
  return routeFetch(
    {
      "/api/turnstile/verify": (_path, init) => {
        verifyBodies.push(jsonBody(init));
        fallback = () => Response.json({ ok: true });
        return Response.json({ ok: true });
      },
    },
    () => fallback(),
  );
}

function createTurnstileInvalidFetch() {
  return vi.fn(async (path: string) =>
    Response.json(
      path === "/api/turnstile/verify"
        ? { error: "TURNSTILE_INVALID" }
        : { error: "TURNSTILE_REQUIRED", sitekey: "sitekey" },
      { status: 403 },
    ),
  );
}

import { createElement } from "react";
import { flushSync } from "react-dom";
import { type Root, createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import TurnstileChallenge from "@/ui/account/turnstile.client";
import { Dialog } from "@/ui/primitives/dialog.client";
import { api } from "@veylo/api-client";
import { jsonBody, routeFetch } from "../../../../../tests/fixtures/http";
import css from "@/styles.css?inline";
let root: Root;
let stylesheet: HTMLStyleElement;
let container: HTMLDivElement;
let callbacks: Parameters<NonNullable<Window["turnstile"]>["render"]>[1];
const render = vi.fn(
  (_container: HTMLElement, options: Parameters<NonNullable<Window["turnstile"]>["render"]>[1]) => {
    callbacks = options;
    return "widget";
  },
);
const remove = vi.fn();
beforeEach(() => {
  stylesheet = document.createElement("style");
  stylesheet.textContent = css;
  document.head.append(stylesheet);
  render.mockClear();
  remove.mockClear();
  vi.stubGlobal("turnstile", { render, remove });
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
  await vi.waitFor(() => expect(render).toHaveBeenCalledTimes(1));
  expect(callbacks).toMatchObject({ sitekey: "sitekey", action: "api", language: "ja" });
  callbacks.callback("token");
  await expect(pending).resolves.toEqual([undefined, undefined]);
  expect(verifyBodies).toEqual([{ token: "token" }]);
  await vi.waitFor(() => expect(remove).toHaveBeenCalledWith("widget"));
  expect(fetch).toHaveBeenCalledTimes(5);
});
it("allows cancelling the verification without retrying the protected request", async () => {
  const fetch = vi.fn(async () =>
    Response.json({ error: "TURNSTILE_REQUIRED", sitekey: "sitekey" }, { status: 403 }),
  );
  vi.stubGlobal("fetch", fetch);
  const rejected = expect(api.v1.turnstile.status()).rejects.toThrow("中止");
  await vi.waitFor(() => expect(render).toHaveBeenCalledTimes(1));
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
it("rejects a widget initialization failure without running the protected operation", async () => {
  render.mockImplementationOnce(() => {
    throw new Error("widget unavailable");
  });
  const fetch = vi.fn(async () =>
    Response.json({ error: "TURNSTILE_REQUIRED", sitekey: "sitekey" }, { status: 403 }),
  );
  vi.stubGlobal("fetch", fetch);
  await expect(api.v1.turnstile.status()).rejects.toThrow("安全確認に失敗");
  expect(fetch).toHaveBeenCalledTimes(1);
});
it("rejects widget errors and unsuccessful server validation", async () => {
  const fetch = createTurnstileInvalidFetch();
  vi.stubGlobal("fetch", fetch);
  const first = expect(api.v1.turnstile.status()).rejects.toThrow("失敗");
  await vi.waitFor(() => expect(render).toHaveBeenCalledTimes(1));
  callbacks["error-callback"]();
  await first;
  const second = expect(api.v1.turnstile.status()).rejects.toThrow("安全確認に失敗");
  await vi.waitFor(() => expect(render).toHaveBeenCalledTimes(2));
  callbacks.callback("invalid");
  await second;
  expect(fetch).toHaveBeenCalledTimes(3);
});
it("fails immediately without hanging when the Turnstile script loads without window.turnstile and allows retry", async () => {
  vi.stubGlobal("turnstile", undefined);
  const fetch = vi.fn(async () =>
    Response.json({ error: "TURNSTILE_REQUIRED", sitekey: "sitekey" }, { status: 403 }),
  );
  vi.stubGlobal("fetch", fetch);
  const { appendSpy, getAttempts } = spyTurnstileScriptRetry();
  await expect(api.v1.turnstile.status()).rejects.toThrow("安全確認に失敗");
  expect(getAttempts()).toBe(1);
  expect(document.head.querySelector('script[src*="turnstile"]')).toBeNull();
  const second = expect(api.v1.turnstile.status()).rejects.toThrow("中止");
  await vi.waitFor(() => expect(render).toHaveBeenCalledTimes(1));
  expect(getAttempts()).toBe(2);
  await page.getByRole("button", { name: "閉じる", exact: true }).click();
  await second;
  appendSpy.mockRestore();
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

function spyTurnstileScriptRetry() {
  let attempts = 0;
  const origAppend = document.head.appendChild.bind(document.head);
  const appendSpy = vi.spyOn(document.head, "appendChild").mockImplementation((node) => {
    if (node instanceof HTMLScriptElement && node.src.includes("turnstile")) {
      attempts++;
      queueMicrotask(() => {
        if (attempts === 2) vi.stubGlobal("turnstile", { render, remove });
        node.dispatchEvent(new Event("load"));
      });
      return node;
    }
    return origAppend(node);
  });
  return { appendSpy, getAttempts: () => attempts };
}

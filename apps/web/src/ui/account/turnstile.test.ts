import { type Root, createRoot } from "react-dom/client";
import { jsonBody } from "../../../../../tests/fixtures/http";
import { createElement } from "react";
import { flushSync } from "react-dom";
import { page } from "vite-plus/test/browser";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { api } from "@veylo/api-client";
import TurnstileChallenge from "@/ui/account/turnstile.client";
let root: Root;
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
  vi.unstubAllGlobals();
});
it("shares one verification between concurrent cloud requests and removes the widget", async () => {
  let verified = false;
  const fetch = vi.fn(async (path: string, init?: RequestInit) => {
    if (path === "/api/turnstile/verify") {
      expect(jsonBody(init)).toEqual({ token: "token" });
      verified = true;
      return Response.json({ ok: true });
    }
    return verified
      ? Response.json({ ok: true })
      : Response.json({ error: "TURNSTILE_REQUIRED", sitekey: "sitekey" }, { status: 403 });
  });
  vi.stubGlobal("fetch", fetch);
  const pending = Promise.all([api.v1.turnstile.status(), api.v1.logout()]);
  await vi.waitFor(() => expect(render).toHaveBeenCalledTimes(1));
  expect(callbacks).toMatchObject({ sitekey: "sitekey", action: "api", language: "ja" });
  callbacks.callback("token");
  await expect(pending).resolves.toEqual([undefined, undefined]);
  await vi.waitFor(() => expect(remove).toHaveBeenCalledWith("widget"));
  expect(fetch).toHaveBeenCalledTimes(5);
});
it("allows cancelling the verification without retrying the protected request", async () => {
  const fetch = vi.fn(async () =>
    Response.json({ error: "TURNSTILE_REQUIRED", sitekey: "sitekey" }, { status: 403 }),
  );
  vi.stubGlobal("fetch", fetch);
  const rejected = expect(api.v1.logout()).rejects.toThrow("中止");
  await vi.waitFor(() => expect(render).toHaveBeenCalledTimes(1));
  await page.getByRole("button", { name: "閉じる", exact: true }).click();
  await rejected;
  expect(fetch).toHaveBeenCalledTimes(1);
});
it("rejects a widget initialization failure without running the protected operation", async () => {
  render.mockImplementationOnce(() => {
    throw new Error("widget unavailable");
  });
  const fetch = vi.fn(async () =>
    Response.json({ error: "TURNSTILE_REQUIRED", sitekey: "sitekey" }, { status: 403 }),
  );
  vi.stubGlobal("fetch", fetch);
  await expect(api.v1.logout()).rejects.toThrow("安全確認に失敗");
  expect(fetch).toHaveBeenCalledTimes(1);
});
it("rejects widget errors and unsuccessful server validation", async () => {
  const fetch = vi.fn(async (path: string) =>
    Response.json(
      path === "/api/turnstile/verify"
        ? { error: "TURNSTILE_INVALID" }
        : { error: "TURNSTILE_REQUIRED", sitekey: "sitekey" },
      { status: 403 },
    ),
  );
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

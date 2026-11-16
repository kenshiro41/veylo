import { jsonBody } from "../../../../tests/fixtures/http";
import { createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { flushSync } from "react-dom";
import { page } from "vitest/browser";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { request } from "@veylo/api-client";
import TurnstileChallenge from "./turnstile.client";

let root: Root;
let container: HTMLDivElement;
let callbacks: Record<string, unknown>;
const render = vi.fn((_container: HTMLElement, options: Record<string, unknown>) => {
  callbacks = options;
  return "widget";
});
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
  const pending = Promise.all([request("/keys"), request("/sync")]);
  await vi.waitFor(() => expect(render).toHaveBeenCalledTimes(1));
  expect(callbacks).toMatchObject({ sitekey: "sitekey", action: "api", language: "ja" });
  (callbacks.callback as (token: string) => void)("token");
  await expect(pending).resolves.toEqual([{ ok: true }, { ok: true }]);
  await vi.waitFor(() => expect(remove).toHaveBeenCalledWith("widget"));
  expect(fetch).toHaveBeenCalledTimes(5);
});

it("allows cancelling the verification without retrying the protected request", async () => {
  const fetch = vi.fn(async () =>
    Response.json({ error: "TURNSTILE_REQUIRED", sitekey: "sitekey" }, { status: 403 }),
  );
  vi.stubGlobal("fetch", fetch);
  const rejected = expect(request("/sync", {})).rejects.toThrow("中止");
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
  await expect(request("/sync", {})).rejects.toThrow("安全確認に失敗");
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
  const first = expect(request("/sync")).rejects.toThrow("失敗");
  await vi.waitFor(() => expect(render).toHaveBeenCalledTimes(1));
  (callbacks["error-callback"] as () => void)();
  await first;
  const second = expect(request("/sync")).rejects.toThrow("安全確認に失敗");
  await vi.waitFor(() => expect(render).toHaveBeenCalledTimes(2));
  (callbacks.callback as (token: string) => void)("invalid");
  await second;
  expect(fetch).toHaveBeenCalledTimes(3);
});

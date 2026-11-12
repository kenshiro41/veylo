import { afterEach, expect, it, vi } from "vitest";
import { api, ApiError, request, setTurnstileHandler } from "./index";
import { encryptedItem, syncEvent } from "../../../tests/fixtures/encrypted";

afterEach(() => vi.unstubAllGlobals());

it("waits for human verification and retries only the rejected request once", async () => {
  const fetch = vi.fn()
    .mockResolvedValueOnce(Response.json({ error: "TURNSTILE_REQUIRED", sitekey: "sitekey" }, { status: 403 }))
    .mockResolvedValueOnce(Response.json({ ok: true }));
  vi.stubGlobal("fetch", fetch);
  const verify = vi.fn(async () => {});
  const unregister = setTurnstileHandler(verify);
  try {
    expect(await request("/sync", { id: "mutation" })).toEqual({ ok: true });
    expect(verify).toHaveBeenCalledExactlyOnceWith("sitekey");
    expect(fetch.mock.calls[1]).toEqual(fetch.mock.calls[0]);
  } finally { unregister(); }
});

it("does not retry mutations after verification is rejected or the retry is denied", async () => {
  const fetch = vi.fn(async () => Response.json({ error: "TURNSTILE_REQUIRED", sitekey: "sitekey" }, { status: 403 }));
  vi.stubGlobal("fetch", fetch);
  const verify = vi.fn().mockRejectedValueOnce(new Error("cancelled")).mockResolvedValue(undefined);
  const unregister = setTurnstileHandler(verify);
  try {
    await expect(request("/sync", {})).rejects.toThrow("cancelled");
    expect(fetch).toHaveBeenCalledTimes(1);
    await expect(request("/sync", {})).rejects.toMatchObject({ status: 403 });
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(verify).toHaveBeenCalledTimes(2);
  } finally { unregister(); }
});

it("performs an uncached GET with same-origin credentials and no JSON body", async () => {
  const fetch = vi.fn().mockResolvedValue(Response.json({ value: "ok" }));
  vi.stubGlobal("fetch", fetch);
  expect(await request("/me")).toEqual({ value: "ok" });
  expect(fetch).toHaveBeenCalledExactlyOnceWith("/api/me", {
    method: "GET",
    credentials: "same-origin",
    headers: {},
    body: undefined,
    cache: "no-store",
    signal: undefined,
  });
});

it.each([null, {}, [], "", false, 0])(
  "serializes %j as a POST body with CSRF headers",
  async (body) => {
    const fetch = vi.fn().mockResolvedValue(Response.json({ ok: true }));
    vi.stubGlobal("fetch", fetch);
    expect(await request("/test", body)).toEqual({ ok: true });
    expect(fetch).toHaveBeenCalledExactlyOnceWith(
      "/api/test",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify(body),
        headers: { "Content-Type": "application/json", "X-Veylo-Request": "1" },
      }),
    );
  },
);

it("honors an explicit method", async () => {
  const fetch = vi.fn().mockResolvedValue(Response.json({ id: "file" }));
  vi.stubGlobal("fetch", fetch);
  await request("/files/file", { data: "encrypted" }, "PUT");
  expect(fetch).toHaveBeenCalledWith("/api/files/file", expect.objectContaining({ method: "PUT" }));
});

it("cancels requests through the browser's AbortSignal", async () => {
  const controller = new AbortController();
  controller.abort();
  await expect(request("/me", undefined, "GET", controller.signal)).rejects.toMatchObject({
    name: "AbortError",
  });
});

it.each([400, 401, 403, 409, 429, 500])(
  "preserves status %i and server details in ApiError",
  async (status) => {
    const data = { error: "rejected", version: 2 };
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json(data, { status })));
    const error = await request("/sync").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ status, data, message: `API: ${status}` });
  },
);

it("propagates network failures and malformed JSON without pretending success", async () => {
  const failure = new TypeError("offline");
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(failure));
  await expect(request("/me")).rejects.toBe(failure);
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("not JSON")));
  await expect(request("/me")).rejects.toBeInstanceOf(SyntaxError);
});

it("validates push and pull responses and retains complete sync events", async () => {
  const item = encryptedItem();
  const event = syncEvent(item);
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(Response.json(event))
    .mockResolvedValueOnce(Response.json({ events: [event], cursor: 1, more: false }))
    .mockResolvedValueOnce(Response.json({ ...event, mutationId: crypto.randomUUID() }))
    .mockResolvedValueOnce(Response.json({ events: [], cursor: -1, more: false }));
  vi.stubGlobal("fetch", fetch);
  const mutation = { id: item.revisionId, baseVersion: 0, item };
  expect(await api.push(mutation)).toEqual(event);
  expect(await api.pull(0)).toEqual({ events: [event], cursor: 1, more: false });
  expect(fetch.mock.calls[0]).toEqual([
    "/api/sync",
    expect.objectContaining({ body: JSON.stringify(mutation) }),
  ]);
  expect(fetch.mock.calls[1][0]).toBe("/api/sync?cursor=0");
  await expect(api.push(mutation)).rejects.toThrow();
  await expect(api.pull(1)).rejects.toThrow();
});

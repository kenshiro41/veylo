import { afterEach, expect, it, onTestFinished, vi } from "vite-plus/test";
import { PQ_REVIEW, PQ_SUITE } from "@veylo/shared";
import { encryptedItem, syncEvent } from "../../../tests/fixtures/encrypted";
import { api, ApiError, isApiErrorCode, setTurnstileHandler } from "./index";
import { request } from "./transport";
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
const nativeTimeout = AbortSignal.timeout.bind(AbortSignal);
const expectedPostHeaders = {
  "Content-Type": "application/json",
  "X-Veylo-Request": "1",
  ...(PQ_REVIEW && { "X-Veylo-Suite": PQ_SUITE }),
};

function createStalledFetch(stage: "headers" | "body") {
  return vi.fn(async (_path: string, init?: RequestInit) => {
    const signal = init?.signal;
    if (stage === "headers") {
      return new Promise<Response>((_resolve, reject) => {
        signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    }
    return new Response(
      new ReadableStream({
        start(stream) {
          signal?.addEventListener("abort", () => stream.error(signal.reason), { once: true });
        },
      }),
    );
  });
}

const shortTimeout = () => nativeTimeout(10);
it("keeps the current verification handler when an older registration is removed", async () => {
  const fetch = vi.fn(async () =>
    Response.json({ error: "TURNSTILE_REQUIRED", sitekey: "sitekey" }, { status: 403 }),
  );
  vi.stubGlobal("fetch", fetch);
  const previous = vi.fn(async () => {});
  const current = vi.fn(async () => {});
  const removePrevious = setTurnstileHandler(previous);
  const removeCurrent = setTurnstileHandler(current);
  onTestFinished(() => {
    removePrevious();
    removeCurrent();
  });
  removePrevious();
  await expect(request("/sync")).rejects.toMatchObject({ status: 403 });
  expect(previous).not.toHaveBeenCalled();
  expect(current).toHaveBeenCalledExactlyOnceWith("sitekey", {
    kind: "challenge",
    signal: undefined,
  });
  expect(fetch).toHaveBeenCalledTimes(2);
  removeCurrent();
  await expect(request("/sync")).rejects.toMatchObject({ status: 403 });
  expect(current).toHaveBeenCalledTimes(1);
  expect(fetch).toHaveBeenCalledTimes(3);
});
it.for([
  { stage: "headers" as const, withCaller: false, signal: () => undefined },
  { stage: "headers" as const, withCaller: true, signal: () => new AbortController().signal },
  { stage: "body" as const, withCaller: false, signal: () => undefined },
  { stage: "body" as const, withCaller: true, signal: () => new AbortController().signal },
])(
  "times out stalled $stage with caller signal: $withCaller",
  { timeout: 1000 },
  async ({ stage, signal }) => {
    const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation(shortTimeout);
    const fetch = createStalledFetch(stage);
    vi.stubGlobal("fetch", fetch);
    await expect(request("/sync", {}, "POST", signal())).rejects.toBeInstanceOf(Error);
    expect(fetch.mock.calls[0][1]?.signal).toMatchObject({
      aborted: true,
      reason: expect.objectContaining({ name: "TimeoutError" }) as unknown,
    });
    expect(timeout).toHaveBeenCalledExactlyOnceWith(30_000);
    expect(fetch).toHaveBeenCalledTimes(1);
  },
);
it("waits for human verification and retries only the rejected request once", async () => {
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(
      Response.json({ error: "TURNSTILE_REQUIRED", sitekey: "sitekey" }, { status: 403 }),
    )
    .mockResolvedValueOnce(Response.json({ ok: true }));
  vi.stubGlobal("fetch", fetch);
  const verify = vi.fn(async () => {});
  onTestFinished(setTurnstileHandler(verify));
  expect(await request("/sync", { id: "mutation" })).toStrictEqual({ ok: true });
  expect(verify).toHaveBeenCalledExactlyOnceWith("sitekey", {
    kind: "challenge",
    signal: undefined,
  });
  expect(fetch.mock.calls[1]).toStrictEqual(fetch.mock.calls[0]);
});
it("does not retry mutations after verification is rejected or the retry is denied", async () => {
  const fetch = vi.fn(async () =>
    Response.json({ error: "TURNSTILE_REQUIRED", sitekey: "sitekey" }, { status: 403 }),
  );
  vi.stubGlobal("fetch", fetch);
  const verify = vi
    .fn()
    .mockRejectedValueOnce(new Error("cancelled"))
    .mockImplementation(async () => {});
  onTestFinished(setTurnstileHandler(verify));
  await expect(request("/sync", {})).rejects.toThrow("cancelled");
  expect(fetch).toHaveBeenCalledTimes(1);
  await expect(request("/sync", {})).rejects.toMatchObject({ status: 403 });
  expect(fetch).toHaveBeenCalledTimes(3);
  expect(verify).toHaveBeenCalledTimes(2);
});
it("performs an uncached GET with same-origin credentials and no JSON body", async () => {
  const fetch = vi.fn().mockResolvedValue(Response.json({ value: "ok" }));
  vi.stubGlobal("fetch", fetch);
  expect(await request("/me")).toStrictEqual({ value: "ok" });
  expect(fetch).toHaveBeenCalledExactlyOnceWith("/api/me", {
    method: "GET",
    credentials: "same-origin",
    headers: {},
    body: undefined,
    cache: "no-store",
    signal: expect.any(AbortSignal) as unknown,
  });
});
it.for([null, {}, [], "", false, 0])(
  "serializes %j as a POST body with CSRF headers",
  async (body) => {
    const fetch = vi.fn().mockResolvedValue(Response.json({ ok: true }));
    vi.stubGlobal("fetch", fetch);
    expect(await request("/test", body)).toStrictEqual({ ok: true });
    expect(fetch).toHaveBeenCalledExactlyOnceWith(
      "/api/test",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify(body),
        headers: expectedPostHeaders,
      }) as unknown,
    );
  },
);
it("honors an explicit method", async () => {
  const fetch = vi.fn().mockResolvedValue(Response.json({ id: "file" }));
  vi.stubGlobal("fetch", fetch);
  await request("/files/file", { data: "encrypted" }, "PUT");
  expect(fetch).toHaveBeenCalledWith(
    "/api/files/file",
    expect.objectContaining({ method: "PUT" }) as unknown,
  );
});
it("rejects requests with an already aborted caller signal", async () => {
  const controller = new AbortController();
  controller.abort();
  await expect(request("/me", undefined, "GET", controller.signal)).rejects.toMatchObject({
    name: "AbortError",
  });
});
it("preserves caller cancellation while waiting for a response", async () => {
  const controller = new AbortController();
  vi.stubGlobal(
    "fetch",
    vi.fn(
      (_path: string, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), {
            once: true,
          });
        }),
    ),
  );
  const pending = request("/me", undefined, "GET", controller.signal);
  const reason = new DOMException("cancelled", "AbortError");
  controller.abort(reason);
  await expect(pending).rejects.toBe(reason);
});
it("gives the retry a fresh deadline after human verification", async () => {
  const first = new AbortController();
  const retry = new AbortController();
  const timeout = vi
    .spyOn(AbortSignal, "timeout")
    .mockReturnValueOnce(first.signal)
    .mockReturnValueOnce(retry.signal);
  const fetch = vi
    .fn(async (_path: string, init?: RequestInit) => {
      init?.signal?.throwIfAborted();
      return Response.json({ ok: true });
    })
    .mockResolvedValueOnce(
      Response.json({ error: "TURNSTILE_REQUIRED", sitekey: "sitekey" }, { status: 403 }),
    );
  vi.stubGlobal("fetch", fetch);
  onTestFinished(
    setTurnstileHandler(async () => {
      first.abort(new DOMException("expired during verification", "TimeoutError"));
    }),
  );
  await expect(request("/sync", {})).resolves.toStrictEqual({ ok: true });
  expect(timeout).toHaveBeenCalledTimes(2);
  expect(fetch.mock.calls[1][1]?.signal).toBe(retry.signal);
});
it("does not retry when the caller cancels during human verification", async () => {
  const controller = new AbortController();
  const fetch = vi.fn(async () =>
    Response.json({ error: "TURNSTILE_REQUIRED", sitekey: "sitekey" }, { status: 403 }),
  );
  vi.stubGlobal("fetch", fetch);
  onTestFinished(
    setTurnstileHandler(async () => {
      controller.abort();
    }),
  );
  await expect(request("/sync", {}, "POST", controller.signal)).rejects.toMatchObject({
    name: "AbortError",
  });
  expect(fetch).toHaveBeenCalledTimes(1);
});
it("also times out the request retried after human verification", async () => {
  vi.spyOn(AbortSignal, "timeout").mockImplementation(shortTimeout);
  const fetch = vi
    .fn(
      (_path: string, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), {
            once: true,
          });
        }),
    )
    .mockResolvedValueOnce(
      Response.json({ error: "TURNSTILE_REQUIRED", sitekey: "sitekey" }, { status: 403 }),
    );
  vi.stubGlobal("fetch", fetch);
  onTestFinished(setTurnstileHandler(async () => {}));
  await expect(request("/sync", {})).rejects.toMatchObject({ name: "TimeoutError" });
  expect(fetch).toHaveBeenCalledTimes(2);
}, 1000);
it.for([400, 401, 403, 409, 429, 500])(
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
  const workspaceId = crypto.randomUUID();
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(Response.json(event))
    .mockResolvedValueOnce(Response.json({ events: [event], cursor: 1, more: false }))
    .mockResolvedValueOnce(Response.json({ events: [], cursor: 1, more: false }))
    .mockResolvedValueOnce(Response.json({ events: [event], cursor: 1, more: false }))
    .mockResolvedValueOnce(Response.json({ events: [], cursor: 0, more: false }))
    .mockResolvedValueOnce(Response.json({ ...event, mutationId: crypto.randomUUID() }))
    .mockResolvedValueOnce(Response.json({ events: [], cursor: -1, more: false }));
  vi.stubGlobal("fetch", fetch);
  const mutation = { id: item.revisionId, baseVersion: 0, item };
  expect(await api.v1.sync.push(mutation)).toStrictEqual(event);
  expect(await api.v1.sync.pull(0)).toStrictEqual({ events: [event], cursor: 1, more: false });
  expect(await api.v1.sync.pull(1, workspaceId)).toStrictEqual({
    events: [],
    cursor: 1,
    more: false,
  });
  expect(await api.v1.sync.stream({ cursor: 0, stream: "navigation" })).toStrictEqual({
    events: [event],
    cursor: 1,
    more: false,
  });
  expect(await api.v1.sync.stream({ cursor: 0, stream: item.id, workspaceId })).toStrictEqual({
    events: [],
    cursor: 0,
    more: false,
  });
  expect(fetch.mock.calls[0]).toStrictEqual([
    "/api/sync",
    expect.objectContaining({ body: JSON.stringify(mutation) }) as unknown,
  ]);
  expect(fetch.mock.calls[1][0]).toBe("/api/sync?cursor=0");
  expect(fetch.mock.calls[2][0]).toBe(`/api/sync?workspace=${workspaceId}&cursor=1`);
  expect(fetch.mock.calls[3][0]).toBe("/api/sync?cursor=0&stream=navigation");
  expect(fetch.mock.calls[4][0]).toBe(
    `/api/sync?cursor=0&stream=${item.id}&workspace=${workspaceId}`,
  );
  await expect(api.v1.sync.push(mutation)).rejects.toThrow(
    expect.objectContaining({ name: "ValiError" }),
  );
  await expect(api.v1.sync.pull(1)).rejects.toThrow(expect.objectContaining({ name: "ValiError" }));
});

it.for([
  [401, "<html><body>401 Unauthorized</body></html>", { "Content-Type": "text/html" }],
  [401, "", { "Content-Type": "text/plain" }],
  [502, "<html><body>502 Bad Gateway</body></html>", { "Content-Type": "text/html" }],
  [502, "", undefined],
  [503, "<html><body>503 Service Unavailable</body></html>", { "Content-Type": "text/html" }],
  [503, "", undefined],
] as const)(
  "converts non-JSON or empty %i error responses (%j) into ApiError instead of SyntaxError",
  async ([status, body, headers]) => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(body, { status, headers })));
    const error = await request("/sync").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ status, data: null, message: `API: ${status}` });
  },
);

it("replays a challenged registration within its monotonic wait budget", async () => {
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(
      Response.json({ error: "TURNSTILE_REQUIRED", sitekey: "sitekey" }, { status: 403 }),
    )
    .mockResolvedValueOnce(Response.json({ ok: true }));
  vi.stubGlobal("fetch", fetch);
  const now = performance.now();
  const clock = vi.spyOn(performance, "now").mockReturnValue(now);
  const wallClock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 600000);
  onTestFinished(
    setTurnstileHandler(async () => {
      wallClock.mockReturnValue(Date.now() - 1200000);
      clock.mockReturnValue(now + 500);
    }),
  );
  await expect(
    request("/auth/register/verify", {}, "POST", { retryDeadline: now + 1000 }),
  ).resolves.toStrictEqual({ ok: true });
  expect(fetch).toHaveBeenCalledTimes(2);
});

it("rejects a challenged registration once its monotonic wait budget expires", async () => {
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(
      Response.json({ error: "TURNSTILE_REQUIRED", sitekey: "sitekey" }, { status: 403 }),
    )
    .mockResolvedValueOnce(Response.json({ ok: true }));
  vi.stubGlobal("fetch", fetch);
  const now = performance.now();
  const clock = vi.spyOn(performance, "now").mockReturnValue(now);
  const wallClock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 600000);
  onTestFinished(
    setTurnstileHandler(async () => {
      wallClock.mockReturnValue(Date.now() - 1200000);
      clock.mockReturnValue(now + 1001);
    }),
  );
  await expect(
    request("/auth/register/verify", {}, "POST", { retryDeadline: now + 1000 }),
  ).rejects.toThrow("期限");
  expect(fetch).toHaveBeenCalledTimes(1);
});

it("requests explicit manual retry instead of automatic challenge when a bounded replay is still denied", async () => {
  const fetch = vi.fn(async () =>
    Response.json({ error: "TURNSTILE_REQUIRED", sitekey: "sitekey" }, { status: 403 }),
  );
  vi.stubGlobal("fetch", fetch);
  const deadline = performance.now() + 60_000;
  const verify = vi
    .fn(async (_sitekey: string, _wait: { kind: string; manualRetry?: boolean }) => {})
    .mockResolvedValueOnce(undefined)
    .mockRejectedValueOnce(new Error("abandoned"));
  onTestFinished(setTurnstileHandler(verify));
  await expect(
    request("/auth/register/verify", {}, "POST", { retryDeadline: deadline }),
  ).rejects.toThrow("abandoned");
  expect(verify).toHaveBeenNthCalledWith(1, "sitekey", {
    kind: "bounded",
    signal: undefined,
    deadline,
    manualRetry: false,
  });
  expect(verify).toHaveBeenNthCalledWith(2, "sitekey", {
    kind: "bounded",
    signal: undefined,
    deadline,
    manualRetry: true,
  });
  expect(fetch).toHaveBeenCalledTimes(2);
});

it("normalizes structured error codes on ApiError and checks them safely with isApiErrorCode", () => {
  const revoked = new ApiError(401, { error: "DEVICE_REVOKED" });
  expect(revoked.code).toBe("DEVICE_REVOKED");
  expect(isApiErrorCode(revoked, "DEVICE_REVOKED")).toBe(true);
  expect(isApiErrorCode(revoked, "DEVICE_REVOKED", 401)).toBe(true);
  expect(isApiErrorCode(revoked, "DEVICE_REVOKED", 403)).toBe(false);
  expect(isApiErrorCode(revoked, ["AUTH_RETRY", "DEVICE_REVOKED"], 401)).toBe(true);
  expect(isApiErrorCode(revoked, ["AUTH_RETRY", "DEVICE_SWITCH_RETRY"], 401)).toBe(false);

  const unknownCode = new ApiError(400, { error: "FUTURE_UNKNOWN_CODE" });
  expect(unknownCode.code).toBe("FUTURE_UNKNOWN_CODE");
  expect(isApiErrorCode(unknownCode, "FUTURE_UNKNOWN_CODE", 400)).toBe(true);

  for (const data of [
    null,
    undefined,
    "plain text",
    [],
    {},
    { error: "" },
    { error: 123 },
    { error: null },
  ]) {
    const err = new ApiError(500, data);
    expect(err.code).toBeUndefined();
    expect(isApiErrorCode(err, "")).toBe(false);
    expect(isApiErrorCode(err, "REQUEST_FAILED", 500)).toBe(false);
  }

  expect(isApiErrorCode(new Error("DEVICE_REVOKED"), "DEVICE_REVOKED")).toBe(false);
  expect(
    isApiErrorCode({ status: 401, data: { error: "DEVICE_REVOKED" } }, "DEVICE_REVOKED", 401),
  ).toBe(false);
});

it("posts the reference scan checkpoint and validates retired attachment IDs", async () => {
  const body = { vaultId: crypto.randomUUID(), cursor: 7, ids: [crypto.randomUUID()] };
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ removed: body.ids }))
    .mockResolvedValueOnce(Response.json({ removed: [42] }));
  vi.stubGlobal("fetch", fetch);
  expect(await api.v1.files.collect(body)).toStrictEqual({ removed: body.ids });
  expect(fetch.mock.calls[0]).toStrictEqual([
    "/api/trash/gc",
    expect.objectContaining({ method: "POST", body: JSON.stringify(body) }) as unknown,
  ]);
  await expect(api.v1.files.collect(body)).rejects.toThrow(
    expect.objectContaining({ name: "ValiError" }),
  );
});

it("accepts only the replaced revision's cursor as the migration receipt", async () => {
  const item = encryptedItem();
  const event = syncEvent(item);
  const previous = { keyVersion: 1, iv: item.content.iv };
  vi.stubGlobal(
    "fetch",
    vi
      .fn()
      .mockResolvedValueOnce(Response.json(event.cursor))
      .mockResolvedValueOnce(Response.json(event.cursor + 1)),
  );
  expect(await api.v1.sync.replaceRevision(event, previous)).toBe(event.cursor);
  await expect(api.v1.sync.replaceRevision(event, previous)).rejects.toThrow(
    expect.objectContaining({ name: "ValiError" }),
  );
});

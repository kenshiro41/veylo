import { afterEach, expect, it, mock, spyOn } from "bun:test";
import { encryptedItem, syncEvent } from "../../../tests/fixtures/encrypted";
import { api, ApiError, setTurnstileHandler, type TurnstileWait } from "./index";
import { request } from "./transport";
const originalFetch = globalThis.fetch;
afterEach(() => {
  mock.restore();
  globalThis.fetch = originalFetch;
});
const nativeTimeout = AbortSignal.timeout.bind(AbortSignal);
it("keeps the current verification handler when an older registration is removed", async () => {
  const fetch = mock(async () =>
    Response.json({ error: "TURNSTILE_REQUIRED", sitekey: "sitekey" }, { status: 403 }),
  );
  Object.assign(globalThis, { fetch });
  const previous = mock(async () => {});
  const current = mock<(_sitekey: string, _wait: TurnstileWait) => Promise<void>>(async () => {});
  const removePrevious = setTurnstileHandler(previous);
  const removeCurrent = setTurnstileHandler(current);
  try {
    removePrevious();
    expect(request("/sync")).rejects.toMatchObject({ status: 403 });
    expect(previous).not.toHaveBeenCalled();
    expect(current.mock.calls).toEqual([
      [
        "sitekey",
        {
          kind: "challenge",
          signal: undefined,
        },
      ],
    ]);
    expect(fetch).toHaveBeenCalledTimes(2);
    removeCurrent();
    expect(request("/sync")).rejects.toMatchObject({ status: 403 });
    expect(current).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledTimes(3);
  } finally {
    removePrevious();
    removeCurrent();
  }
});
it.each([
  ["headers", false],
  ["headers", true],
  ["body", false],
  ["body", true],
] as const)(
  "times out stalled %s with caller signal: %s",
  async (stage, withCaller) => {
    const timeout = spyOn(AbortSignal, "timeout").mockImplementation(() => nativeTimeout(10));
    const fetch = mock(async (_path: string, init?: RequestInit) => {
      const signal = init?.signal;
      if (stage === "headers")
        return new Promise<Response>((_resolve, reject) => {
          signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
      return new Response(
        new ReadableStream({
          start(stream) {
            signal?.addEventListener("abort", () => stream.error(signal.reason), { once: true });
          },
        }),
      );
    });
    Object.assign(globalThis, { fetch });
    expect(
      request("/sync", {}, "POST", withCaller ? new AbortController().signal : undefined),
    ).rejects.toBeInstanceOf(Error);
    expect(fetch.mock.calls[0][1]?.signal).toMatchObject({
      aborted: true,
      reason: expect.objectContaining({ name: "TimeoutError" }) as unknown,
    });
    expect(timeout.mock.calls).toEqual([[30_000]]);
    expect(fetch).toHaveBeenCalledTimes(1);
  },
  1000,
);
it("waits for human verification and retries only the rejected request once", async () => {
  const fetch = mock()
    .mockResolvedValueOnce(
      Response.json({ error: "TURNSTILE_REQUIRED", sitekey: "sitekey" }, { status: 403 }),
    )
    .mockResolvedValueOnce(Response.json({ ok: true }));
  Object.assign(globalThis, { fetch });
  const verify = mock<(_sitekey: string, _wait: TurnstileWait) => Promise<void>>(async () => {});
  const unregister = setTurnstileHandler(verify);
  try {
    expect(await request("/sync", { id: "mutation" })).toEqual({ ok: true });
    expect(verify.mock.calls).toEqual([
      [
        "sitekey",
        {
          kind: "challenge",
          signal: undefined,
        },
      ],
    ]);
    expect(fetch.mock.calls[1]).toEqual(fetch.mock.calls[0]);
  } finally {
    unregister();
  }
});
it("does not retry mutations after verification is rejected or the retry is denied", async () => {
  const fetch = mock(async () =>
    Response.json({ error: "TURNSTILE_REQUIRED", sitekey: "sitekey" }, { status: 403 }),
  );
  Object.assign(globalThis, { fetch });
  const verify = mock()
    .mockRejectedValueOnce(new Error("cancelled"))
    .mockImplementation(async () => {});
  const unregister = setTurnstileHandler(verify);
  try {
    expect(request("/sync", {})).rejects.toThrow("cancelled");
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(request("/sync", {})).rejects.toMatchObject({ status: 403 });
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(verify).toHaveBeenCalledTimes(2);
  } finally {
    unregister();
  }
});
it("performs an uncached GET with same-origin credentials and no JSON body", async () => {
  const fetch = mock().mockResolvedValue(Response.json({ value: "ok" }));
  Object.assign(globalThis, { fetch });
  expect(await request("/me")).toEqual({ value: "ok" });
  expect(fetch.mock.calls).toEqual([
    [
      "/api/me",
      {
        method: "GET",
        credentials: "same-origin",
        headers: {},
        body: undefined,
        cache: "no-store",
        signal: expect.any(AbortSignal) as unknown,
      },
    ],
  ]);
});
it.each([{ body: null }, { body: {} }, { body: [] }, { body: "" }, { body: false }, { body: 0 }])(
  "serializes %j as a POST body with CSRF headers",
  async ({ body }) => {
    const fetch = mock().mockResolvedValue(Response.json({ ok: true }));
    Object.assign(globalThis, { fetch });
    expect(await request("/test", body)).toEqual({ ok: true });
    expect(fetch.mock.calls).toEqual([
      [
        "/api/test",
        expect.objectContaining({
          method: "POST",
          body: JSON.stringify(body),
          headers: { "Content-Type": "application/json", "X-Veylo-Request": "1" },
        }) as unknown,
      ],
    ]);
  },
);
it("honors an explicit method", async () => {
  const fetch = mock().mockResolvedValue(Response.json({ id: "file" }));
  Object.assign(globalThis, { fetch });
  await request("/files/file", { data: "encrypted" }, "PUT");
  expect(fetch).toHaveBeenCalledWith(
    "/api/files/file",
    expect.objectContaining({ method: "PUT" }) as unknown,
  );
});
it("cancels requests through the browser's AbortSignal", async () => {
  const controller = new AbortController();
  controller.abort();
  expect(request("/me", undefined, "GET", controller.signal)).rejects.toMatchObject({
    name: "AbortError",
  });
});
it("preserves caller cancellation while waiting for a response", async () => {
  const controller = new AbortController();
  Object.assign(globalThis, {
    fetch: mock(
      (_path: string, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), {
            once: true,
          });
        }),
    ),
  });
  const pending = request("/me", undefined, "GET", controller.signal);
  const reason = new DOMException("cancelled", "AbortError");
  controller.abort(reason);
  expect(pending).rejects.toBe(reason);
});
it("gives the retry a fresh deadline after human verification", async () => {
  const first = new AbortController();
  const retry = new AbortController();
  const timeout = spyOn(AbortSignal, "timeout")
    .mockReturnValueOnce(first.signal)
    .mockReturnValueOnce(retry.signal);
  const fetch = mock(async (_path: string, init?: RequestInit) => {
    init?.signal?.throwIfAborted();
    return Response.json({ ok: true });
  }).mockResolvedValueOnce(
    Response.json({ error: "TURNSTILE_REQUIRED", sitekey: "sitekey" }, { status: 403 }),
  );
  Object.assign(globalThis, { fetch });
  const unregister = setTurnstileHandler(async () => {
    first.abort(new DOMException("expired during verification", "TimeoutError"));
  });
  try {
    expect(request("/sync", {})).resolves.toEqual({ ok: true });
    expect(timeout).toHaveBeenCalledTimes(2);
    expect(fetch.mock.calls[1][1]?.signal).toBe(retry.signal);
  } finally {
    unregister();
  }
});
it("does not retry when the caller cancels during human verification", async () => {
  const controller = new AbortController();
  const fetch = mock(async () =>
    Response.json({ error: "TURNSTILE_REQUIRED", sitekey: "sitekey" }, { status: 403 }),
  );
  Object.assign(globalThis, { fetch });
  const unregister = setTurnstileHandler(async () => {
    controller.abort();
  });
  try {
    expect(request("/sync", {}, "POST", controller.signal)).rejects.toMatchObject({
      name: "AbortError",
    });
    expect(fetch).toHaveBeenCalledTimes(1);
  } finally {
    unregister();
  }
});
it("also times out the request retried after human verification", async () => {
  spyOn(AbortSignal, "timeout").mockImplementation(() => nativeTimeout(10));
  const fetch = mock(
    (_path: string, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), {
          once: true,
        });
      }),
  ).mockResolvedValueOnce(
    Response.json({ error: "TURNSTILE_REQUIRED", sitekey: "sitekey" }, { status: 403 }),
  );
  Object.assign(globalThis, { fetch });
  const unregister = setTurnstileHandler(async () => {});
  try {
    expect(request("/sync", {})).rejects.toMatchObject({ name: "TimeoutError" });
    expect(fetch).toHaveBeenCalledTimes(2);
  } finally {
    unregister();
  }
}, 1000);
it.each([400, 401, 403, 409, 429, 500])(
  "preserves status %i and server details in ApiError",
  async (status) => {
    const data = { error: "rejected", version: 2 };
    Object.assign(globalThis, { fetch: mock().mockResolvedValue(Response.json(data, { status })) });
    const error = await request("/sync").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ status, data, message: `API: ${status}` });
  },
);
it("propagates network failures and malformed JSON without pretending success", async () => {
  const failure = new TypeError("offline");
  Object.assign(globalThis, { fetch: mock().mockRejectedValue(failure) });
  expect(request("/me")).rejects.toBe(failure);
  Object.assign(globalThis, { fetch: mock().mockResolvedValue(new Response("not JSON")) });
  expect(request("/me")).rejects.toBeInstanceOf(SyntaxError);
});
it("validates push and pull responses and retains complete sync events", async () => {
  const item = encryptedItem();
  const event = syncEvent(item);
  const workspaceId = crypto.randomUUID();
  const fetch = mock()
    .mockResolvedValueOnce(Response.json(event))
    .mockResolvedValueOnce(Response.json({ events: [event], cursor: 1, more: false }))
    .mockResolvedValueOnce(Response.json({ events: [], cursor: 1, more: false }))
    .mockResolvedValueOnce(Response.json({ events: [event], cursor: 1, more: false }))
    .mockResolvedValueOnce(Response.json({ events: [], cursor: 0, more: false }))
    .mockResolvedValueOnce(Response.json({ ...event, mutationId: crypto.randomUUID() }))
    .mockResolvedValueOnce(Response.json({ events: [], cursor: -1, more: false }));
  Object.assign(globalThis, { fetch });
  const mutation = { id: item.revisionId, baseVersion: 0, item };
  expect(await api.v1.sync.push(mutation)).toEqual(event);
  expect(await api.v1.sync.pull(0)).toEqual({ events: [event], cursor: 1, more: false });
  expect(await api.v1.sync.pull(1, workspaceId)).toEqual({ events: [], cursor: 1, more: false });
  expect(await api.v1.sync.stream({ cursor: 0, stream: "navigation" })).toEqual({
    events: [event],
    cursor: 1,
    more: false,
  });
  expect(await api.v1.sync.stream({ cursor: 0, stream: item.id, workspaceId })).toEqual({
    events: [],
    cursor: 0,
    more: false,
  });
  expect(fetch.mock.calls[0]).toEqual([
    "/api/sync",
    expect.objectContaining({ body: JSON.stringify(mutation) }) as unknown,
  ]);
  expect(fetch.mock.calls[1][0]).toBe("/api/sync?cursor=0");
  expect(fetch.mock.calls[2][0]).toBe(`/api/sync?workspace=${workspaceId}&cursor=1`);
  expect(fetch.mock.calls[3][0]).toBe("/api/sync?cursor=0&stream=navigation");
  expect(fetch.mock.calls[4][0]).toBe(
    `/api/sync?cursor=0&stream=${item.id}&workspace=${workspaceId}`,
  );
  expect(api.v1.sync.push(mutation)).rejects.toThrow();
  expect(api.v1.sync.pull(1)).rejects.toThrow();
});

it.each([
  [401, "<html><body>401 Unauthorized</body></html>", "text/html"],
  [401, "", "text/plain"],
  [502, "<html><body>502 Bad Gateway</body></html>", "text/html"],
  [502, "", ""],
  [503, "<html><body>503 Service Unavailable</body></html>", "text/html"],
  [503, "", ""],
] as const)(
  "converts non-JSON or empty %i error responses (%j) into ApiError instead of SyntaxError",
  async (status, body, contentType) => {
    const headers = contentType ? { "Content-Type": contentType } : undefined;
    Object.assign(globalThis, {
      fetch: mock().mockResolvedValue(new Response(body, { status, headers })),
    });
    const error = await request("/sync").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ status, data: null, message: `API: ${status}` });
  },
);

it.each([false, true])(
  "replays a challenged registration only within its monotonic wait budget: expired=%s",
  async (expired) => {
    const fetch = mock()
      .mockResolvedValueOnce(
        Response.json({ error: "TURNSTILE_REQUIRED", sitekey: "sitekey" }, { status: 403 }),
      )
      .mockResolvedValueOnce(Response.json({ ok: true }));
    Object.assign(globalThis, { fetch });
    const now = performance.now();
    const clock = spyOn(performance, "now").mockReturnValue(now);
    const wallClock = spyOn(Date, "now").mockReturnValue(Date.now() + 600000);
    const unregister = setTurnstileHandler(async () => {
      wallClock.mockReturnValue(Date.now() - 1200000);
      clock.mockReturnValue(now + (expired ? 1001 : 500));
    });
    try {
      const pending = request("/auth/register/verify", {}, "POST", { retryDeadline: now + 1000 });
      if (expired) {
        expect(pending).rejects.toThrow("期限");
        expect(fetch).toHaveBeenCalledTimes(1);
      } else {
        expect(pending).resolves.toEqual({ ok: true });
        expect(fetch).toHaveBeenCalledTimes(2);
      }
    } finally {
      unregister();
    }
  },
);

it("requests explicit manual retry instead of automatic challenge when a bounded replay is still denied", async () => {
  const fetch = mock(async () =>
    Response.json({ error: "TURNSTILE_REQUIRED", sitekey: "sitekey" }, { status: 403 }),
  );
  Object.assign(globalThis, { fetch });
  const deadline = performance.now() + 60_000;
  const verify = mock(async (_sitekey: string, wait: { kind: string; manualRetry?: boolean }) => {
    if (wait.kind === "bounded" && wait.manualRetry) throw new Error("abandoned");
  });
  const unregister = setTurnstileHandler(verify);
  try {
    expect(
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
  } finally {
    unregister();
  }
});

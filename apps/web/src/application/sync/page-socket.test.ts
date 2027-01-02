import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { VaultSocket } from "@/application/sync/page-socket.client";
import { PQ_REVIEW, PQ_SUITE, type AwarenessMessage, type AwarenessRequest } from "@veylo/shared";
import { syncEvent } from "../../../../../tests/fixtures/encrypted";
import { requireValue } from "../../../../../tests/fixtures/required";
class Socket extends EventTarget {
  static OPEN = 1;
  static instances: Socket[] = [];
  readyState = 0;
  send = vi.fn();
  constructor(readonly url: URL) {
    super();
    Socket.instances.push(this);
  }
  open() {
    this.readyState = 1;
    this.dispatchEvent(new Event("open"));
  }
  message(data: unknown) {
    this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(data) }));
  }
  close(code = 1000, reason = "") {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.dispatchEvent(new CloseEvent("close", { code, reason }));
  }
}
const session = { userId: crypto.randomUUID(), deviceId: crypto.randomUUID(), approved: true };
let connection: VaultSocket | undefined;
const changed = vi.fn();
const failed = vi.fn();
const status = vi.fn();
const accessChanged = vi.fn();
beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(Math, "random").mockReturnValue(0);
  vi.spyOn(navigator, "onLine", "get").mockReturnValue(true);
  Socket.instances = [];
  changed.mockReset();
  failed.mockReset();
  status.mockReset();
  accessChanged.mockReset();
  vi.stubGlobal("WebSocket", Socket);
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json({ ok: true })),
  );
});
afterEach(() => {
  connection?.close();
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
const start = async (workspaceId?: string) => {
  connection = new VaultSocket({ session, changed, status, failed, accessChanged }, workspaceId);
  await vi.advanceTimersByTimeAsync(0);
  await vi.waitFor(() => expect(Socket.instances).toHaveLength(1));
  return requireValue(Socket.instances.at(-1));
};
it("checks the vault on open and routes hints across pages without a Turnstile preflight", async () => {
  const workspaceId = crypto.randomUUID();
  const socket = await start(workspaceId);
  expect(socket.url.pathname).toBe("/api/sync/socket");
  expect(socket.url.searchParams.get("workspace")).toBe(workspaceId);
  socket.open();
  expect(fetch).not.toHaveBeenCalled();
  expect(socket.send).toHaveBeenCalledExactlyOnceWith("ping");
  const state = { type: "status", cursor: 0, keys: "a".repeat(64), workspaces: "b".repeat(64) };
  socket.message(state);
  expect(status).toHaveBeenCalledExactlyOnceWith(state);
  expect(connection?.ready).toBe(true);
  socket.message({ type: "sync", pageId: crypto.randomUUID(), cursor: 100 });
  socket.message({ type: "sync", pageId: crypto.randomUUID(), cursor: 101 });
  expect(changed.mock.calls).toStrictEqual([[100], [101]]);
  await vi.advanceTimersByTimeAsync(59000);
  expect(socket.send).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1000);
  expect(socket.send).toHaveBeenCalledTimes(2);
});
it("transports encrypted mutations and validates the acknowledgement ID", async () => {
  const event = syncEvent();
  const socket = await start();
  socket.open();
  const mutation = { id: event.mutationId, item: event.item, baseVersion: event.version - 1 };
  const sent = requireValue(connection).push(mutation);
  expect(socket.send).toHaveBeenCalledWith(JSON.stringify(expectedMutationPayload(mutation)));
  socket.message({ type: "ack", mutationId: mutation.id, event });
  await expect(sent).resolves.toStrictEqual(event);
  expect(changed).not.toHaveBeenCalled();
});
it("preserves conflict errors for automatic CRDT reconciliation", async () => {
  const event = syncEvent();
  const socket = await start();
  socket.open();
  const sent = requireValue(connection).push({
    id: event.mutationId,
    item: event.item,
    baseVersion: 0,
  });
  const expected = expect(sent).rejects.toMatchObject({
    status: 409,
    data: { item: event.item, version: 1 },
  });
  socket.message({
    type: "error",
    mutationId: event.mutationId,
    status: 409,
    data: { item: event.item, version: 1 },
  });
  await expected;
});
it("retries an unacknowledged edit over HTTP during a required socket restart", async () => {
  const event = syncEvent();
  const socket = await start(event.item.vaultId);
  socket.open();
  const mutation = { id: event.mutationId, item: event.item, baseVersion: 0 };
  const sent = requireValue(connection).push(mutation);
  const rejected = expect(sent).rejects.toThrow("切断");
  socket.close(1012, "SYNC_REQUIRED");
  await rejected;
  vi.mocked(fetch).mockResolvedValueOnce(Response.json(event));
  await expect(requireValue(connection).push(mutation)).resolves.toStrictEqual(event);
  expect(fetch).toHaveBeenCalledWith(
    "/api/sync",
    expect.objectContaining({
      method: "POST",
      body: JSON.stringify(mutation),
    }),
  );
  await vi.advanceTimersByTimeAsync(1000);
  await vi.waitFor(() => expect(Socket.instances).toHaveLength(2));
  expect(Socket.instances[1].url.searchParams.get("workspace")).toBe(event.item.vaultId);
  Socket.instances[1].open();
  expect(Socket.instances[1].send).toHaveBeenCalledWith("ping");
});
it("backs off with jitter when connections open but never complete reconciliation", async () => {
  vi.mocked(Math.random).mockReturnValue(0.8);
  const socket = await start();
  socket.open();
  socket.close();
  await vi.advanceTimersByTimeAsync(1199);
  expect(Socket.instances).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(1);
  const retry = Socket.instances[1];
  retry.open();
  retry.close();
  await vi.advanceTimersByTimeAsync(2399);
  expect(Socket.instances).toHaveLength(2);
  await vi.advanceTimersByTimeAsync(1);
  expect(Socket.instances).toHaveLength(3);
});
it("retries rate-limited changes after the limit period without reporting an authentication failure", async () => {
  const event = syncEvent();
  const socket = await start();
  socket.open();
  const mutation = { id: event.mutationId, item: event.item, baseVersion: 0 };
  const sent = requireValue(connection).push(mutation);
  const rejected = expect(sent).rejects.toThrow("切断");
  socket.close(1008, "RATE_LIMITED");
  await rejected;
  expect(failed).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(59999);
  expect(Socket.instances).toHaveLength(1);
  expect(socket.send).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(1);
  expect(Socket.instances).toHaveLength(2);
  const reconnected = Socket.instances[1];
  reconnected.open();
  expect(Socket.instances[1].send).toHaveBeenCalledWith("ping");
  const retried = requireValue(connection).push(mutation);
  expect(reconnected.send).toHaveBeenCalledWith(JSON.stringify(expectedMutationPayload(mutation)));
  reconnected.message({ type: "ack", mutationId: mutation.id, event });
  await expect(retried).resolves.toStrictEqual(event);
  expect(failed).not.toHaveBeenCalled();
});
it("cancels a rate-limit retry when the page closes", async () => {
  const socket = await start();
  socket.open();
  socket.close(1008, "RATE_LIMITED");
  requireValue(connection).close();
  await vi.advanceTimersByTimeAsync(60000);
  expect(Socket.instances).toHaveLength(1);
  expect(failed).not.toHaveBeenCalled();
});
it("times out lost acknowledgements and stops reconnecting after an authorization failure", async () => {
  const event = syncEvent();
  const socket = await start();
  socket.open();
  socket.message({ type: "status", cursor: 0, keys: "a".repeat(64), workspaces: "b".repeat(64) });
  const sent = requireValue(connection).push({
    id: event.mutationId,
    item: event.item,
    baseVersion: 0,
  });
  const rejected = expect(sent).rejects.toThrow("タイムアウト");
  vi.advanceTimersByTime(10000);
  await rejected;
  await vi.advanceTimersByTimeAsync(1000);
  await vi.waitFor(() => expect(Socket.instances).toHaveLength(2));
  vi.mocked(fetch).mockResolvedValueOnce(
    Response.json({ error: "SESSION_EXPIRED" }, { status: 401 }),
  );
  Socket.instances[1].close(1008, "SESSION_EXPIRED");
  await vi.advanceTimersByTimeAsync(60000);
  expect(Socket.instances).toHaveLength(2);
  await vi.waitFor(() =>
    expect(failed).toHaveBeenCalledWith(expect.objectContaining({ status: 401 }) as unknown),
  );
});
it("rejects unexpected data frames and cancels reconnect when the vault closes", async () => {
  const event = syncEvent();
  const socket = await start();
  socket.open();
  socket.message({ type: "event", event });
  expect(failed).toHaveBeenCalledWith(
    expect.objectContaining({
      message: expect.stringContaining("応答が不正") as unknown,
    }) as unknown,
  );
  requireValue(connection).close();
  vi.advanceTimersByTime(60000);
  expect(Socket.instances).toHaveLength(1);
});

it("handles resume across CONNECTING, disconnected, and RATE_LIMITED states without duplicate sockets", async () => {
  const fallback = vi.fn();
  connection = new VaultSocket({ session, changed, status, failed, accessChanged, fallback });
  await vi.advanceTimersByTimeAsync(0);
  const first = requireValue(Socket.instances.at(0));

  expect(connection.resume()).toBe(true);
  expect(Socket.instances).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(2000);
  expect(fallback).toHaveBeenCalledTimes(1);

  first.open();
  first.close(1008, "RATE_LIMITED");
  expect(connection.resume()).toBe(true);
  expect(Socket.instances).toHaveLength(1);

  await vi.advanceTimersByTimeAsync(60000);
  expect(Socket.instances).toHaveLength(2);
  const second = Socket.instances[1];
  second.open();
  second.close(1006, "");
  expect(connection.resume()).toBe(true);
  expect(Socket.instances).toHaveLength(3);
});

it("probes session status on failed upgrades, stops on 401/unapproved, and retries Turnstile only on 4003", async () => {
  const fallback = vi.fn();
  const meResponse = session;
  const fetchMock = vi
    .fn<() => Promise<Response>>()
    .mockResolvedValueOnce(Response.json({ error: "REQUEST_FAILED" }, { status: 503 }))
    .mockResolvedValueOnce(Response.json(meResponse));
  vi.stubGlobal("fetch", fetchMock);
  connection = new VaultSocket({ session, changed, status, failed, accessChanged, fallback });
  await vi.advanceTimersByTimeAsync(0);
  Socket.instances[0].close(1006, "");
  await vi.advanceTimersByTimeAsync(1000);
  await vi.waitFor(() => expect(failed).toHaveBeenCalledTimes(1));
  expect(fetchMock).toHaveBeenCalledWith("/api/me", expect.anything());
  expect(Socket.instances).toHaveLength(1);

  await vi.advanceTimersByTimeAsync(2000);
  await vi.waitFor(() => expect(Socket.instances).toHaveLength(2));
  Socket.instances[1].close(1006, "");
  expect(fallback).toHaveBeenCalledTimes(1);

  fetchMock.mockResolvedValueOnce(Response.json({ error: "SESSION_EXPIRED" }, { status: 401 }));
  await vi.advanceTimersByTimeAsync(4000);
  await vi.waitFor(() => expect(failed).toHaveBeenCalledTimes(2));
  expect(failed).toHaveBeenLastCalledWith(expect.objectContaining({ status: 401 }) as unknown);
  await vi.advanceTimersByTimeAsync(60000);
  expect(Socket.instances).toHaveLength(2);
});

it("verifies Turnstile status only when closed with legacy 4003", async () => {
  const fetchMock = vi
    .fn<() => Promise<Response>>()
    .mockResolvedValueOnce(
      Response.json({ error: "TURNSTILE_REQUIRED", sitekey: "test" }, { status: 403 }),
    )
    .mockResolvedValueOnce(Response.json({ ok: true }));
  vi.stubGlobal("fetch", fetchMock);
  const socket = await start();
  socket.open();
  socket.close(4003, "TURNSTILE_REQUIRED");
  await vi.advanceTimersByTimeAsync(1000);
  await vi.waitFor(() => expect(failed).toHaveBeenCalledTimes(1));
  expect(fetchMock).toHaveBeenCalledWith("/api/turnstile/status", expect.anything());
  await vi.advanceTimersByTimeAsync(2000);
  await vi.waitFor(() => expect(Socket.instances).toHaveLength(2));
});

it("ignores stale close events and recovers synchronously if ping send throws", async () => {
  const socket = await start();
  socket.open();
  socket.message({ type: "status", cursor: 0, keys: "a".repeat(64), workspaces: "b".repeat(64) });
  socket.send.mockImplementationOnce(() => {
    throw new Error("broken pipe");
  });
  expect(requireValue(connection).check()).toBe(false);
  expect(Socket.instances).toHaveLength(1);

  await vi.advanceTimersByTimeAsync(1000);
  expect(Socket.instances).toHaveLength(2);
  const second = Socket.instances[1];
  second.open();
  second.message({ type: "status", cursor: 0, keys: "a".repeat(64), workspaces: "b".repeat(64) });
  socket.dispatchEvent(new CloseEvent("close", { code: 1006, reason: "" }));
  expect(requireValue(connection).check()).toBe(true);
});

async function settleResponse(
  deferred: { resolve: (value: Response) => void },
  body: unknown,
  init?: ResponseInit,
) {
  const response = Response.json(body, init);
  const bodyRead = Promise.withResolvers<void>();
  const originalText = response.text.bind(response);
  response.text = async () => {
    const text = await originalText();
    bodyRead.resolve();
    return text;
  };
  deferred.resolve(response);
  await bodyRead.promise;
  await vi.advanceTimersByTimeAsync(0);
}

it("ignores stale session verification results after resume() establishes a newer connection", async () => {
  const stale401 = Promise.withResolvers<Response>();
  const staleUnapproved = Promise.withResolvers<Response>();
  const fetchMock = vi
    .fn<() => Promise<Response>>()
    .mockReturnValueOnce(stale401.promise)
    .mockReturnValueOnce(staleUnapproved.promise);
  vi.stubGlobal("fetch", fetchMock);

  const first = await start();
  first.close(1006, "");
  await vi.advanceTimersByTimeAsync(1000);
  await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));

  expect(requireValue(connection).resume()).toBe(true);
  const second = requireValue(Socket.instances.at(1));
  second.open();
  second.message({ type: "status", cursor: 0, keys: "a".repeat(64), workspaces: "b".repeat(64) });

  await settleResponse(stale401, { error: "SESSION_EXPIRED" }, { status: 401 });
  expect(failed).not.toHaveBeenCalled();
  expect(second.readyState).toBe(1);
  expect(connection?.ready).toBe(true);

  second.close(1006, "");
  await vi.advanceTimersByTimeAsync(1000);
  const third = requireValue(Socket.instances.at(2));
  third.close(1006, "");
  await vi.advanceTimersByTimeAsync(2000);
  await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));

  expect(requireValue(connection).resume()).toBe(true);
  const fourth = requireValue(Socket.instances.at(3));
  fourth.open();
  fourth.message({ type: "status", cursor: 0, keys: "a".repeat(64), workspaces: "b".repeat(64) });
  await settleResponse(staleUnapproved, {
    userId: crypto.randomUUID(),
    deviceId: crypto.randomUUID(),
    approved: false,
  });
  expect(failed).not.toHaveBeenCalled();
  expect(fourth.readyState).toBe(1);
  expect(connection?.ready).toBe(true);
});

it("rechecks the same device after a rotation in another tab, including offline resume", async () => {
  const first = await start();
  first.open();
  vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
  first.close(1008, "SESSION_EXPIRED");
  vi.mocked(fetch).mockResolvedValueOnce(Response.json(session));
  vi.spyOn(navigator, "onLine", "get").mockReturnValue(true);
  window.dispatchEvent(new Event("online"));
  connection?.resume();
  expect(Socket.instances).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(1000);
  await vi.waitFor(() => expect(Socket.instances).toHaveLength(2));
  const second = Socket.instances[1];
  second.open();
  vi.mocked(fetch).mockResolvedValueOnce(
    Response.json({ ...session, deviceId: crypto.randomUUID() }),
  );
  second.close(1008, "SESSION_EXPIRED");
  await vi.advanceTimersByTimeAsync(3000);
  await vi.waitFor(() =>
    expect(failed).toHaveBeenCalledWith(
      expect.objectContaining({ code: "SESSION_CHANGED" }) as unknown,
    ),
  );
  expect(Socket.instances).toHaveLength(2);
});
it("keeps the socket usable and retries the same mutation after a budget rejection", async () => {
  const event = syncEvent();
  const socket = await start();
  socket.open();
  const mutation = { id: event.mutationId, item: event.item, baseVersion: 0 };
  const sent = requireValue(connection).push(mutation);
  socket.message({
    type: "error",
    mutationId: mutation.id,
    status: 429,
    data: { error: "WRITE_BUDGET_EXCEEDED" },
  });
  await expect(sent).rejects.toMatchObject({ status: 429, code: "WRITE_BUDGET_EXCEEDED" });
  const retry = requireValue(connection).push(mutation);
  socket.message({ type: "ack", mutationId: mutation.id, event });
  await expect(retry).resolves.toStrictEqual(event);
  expect(failed).not.toHaveBeenCalled();
});

it("refreshes revoked workspace access after an offline close without reopening the socket", async () => {
  const socket = await start(crypto.randomUUID());
  socket.open();
  vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
  socket.close(4004);
  expect(accessChanged).not.toHaveBeenCalled();
  vi.mocked(fetch)
    .mockResolvedValueOnce(Response.json(session))
    .mockResolvedValueOnce(Response.json([]));
  vi.spyOn(navigator, "onLine", "get").mockReturnValue(true);
  connection?.resume();
  await vi.advanceTimersByTimeAsync(1000);
  await vi.waitFor(() => expect(accessChanged).toHaveBeenCalled());
  connection?.resume();
  await vi.advanceTimersByTimeAsync(3000);
  expect(Socket.instances).toHaveLength(1);
  expect(failed).not.toHaveBeenCalled();
});

it("sends and receives encrypted awareness frames and reports the latest subscription", async () => {
  const awareness = vi.fn<(message: AwarenessMessage) => void>();
  const subscribed = vi.fn<(pageId: string | null) => void>();
  connection = new VaultSocket(
    { session, changed, status, failed, accessChanged, awareness, subscribed },
    crypto.randomUUID(),
  );
  await vi.advanceTimersByTimeAsync(0);
  const socket = requireValue(Socket.instances.at(-1));
  const request: AwarenessRequest = {
    type: "awareness",
    pageId: crypto.randomUUID(),
    keyVersion: 1,
    envelope: { v: 1, iv: "A".repeat(16), data: "A".repeat(64) },
  };
  expect(requireValue(connection).sendAwareness(request)).toBe(false);
  socket.open();
  socket.message({ type: "status", cursor: 0, keys: "a".repeat(64), workspaces: "b".repeat(64) });
  expect(requireValue(connection).sendAwareness(request)).toBe(true);
  expect(socket.send).toHaveBeenLastCalledWith(JSON.stringify(request));
  socket.send.mockImplementationOnce(() => {
    throw new Error("broken pipe");
  });
  expect(requireValue(connection).sendAwareness(request)).toBe(false);
  const message: AwarenessMessage = { ...request, senderId: crypto.randomUUID() };
  socket.message(message);
  expect(awareness).toHaveBeenCalledExactlyOnceWith(message);

  const idA = crypto.randomUUID();
  const idB = crypto.randomUUID();
  const pageA = crypto.randomUUID();
  const pageB = crypto.randomUUID();
  vi.spyOn(crypto, "randomUUID").mockReturnValueOnce(idA).mockReturnValueOnce(idB);
  const history = { events: [], cursor: 0, more: false };
  const readingA = requireValue(connection).read(0, pageA, true);
  const readingB = requireValue(connection).read(0, pageB, true);
  socket.message({ type: "history", id: idA, history });
  await expect(readingA).resolves.toStrictEqual(history);
  expect(subscribed).not.toHaveBeenCalled();
  socket.message({ type: "history", id: idB, history });
  await expect(readingB).resolves.toStrictEqual(history);
  expect(subscribed).toHaveBeenCalledExactlyOnceWith(pageB);
});

function expectedMutationPayload<T>(mutation: T) {
  return PQ_REVIEW ? { suite: PQ_SUITE, mutation } : mutation;
}

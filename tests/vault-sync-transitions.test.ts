import * as v from "valibot";
import { expect, it, vi } from "vite-plus/test";
import { subscribeVaultConnection } from "@/application/lifecycle/browser-lifecycle.client";
import { editPage, loadPage, snapshotPage } from "@/application/pages/page-crdt.client";
import {
  lockVault,
  openVault,
  remove,
  save,
  switchWorkspace,
  updatePage,
  useVault,
} from "@/application/vault.client";
import { createItem, pageMetadata } from "../packages/core/src/index";
import { encryptItem, encryptPageMetadata, newWorkspace } from "../packages/crypto/src/index";
import {
  mutationSchema,
  navigationEvent,
  streamRequestSchema,
  type EncryptedItem,
  type SyncEvent,
  type Workspace,
} from "../packages/shared/src/index";
import { syncEvent, syncPullResponse } from "./fixtures/encrypted";
import { requestPath, routeFetch } from "./fixtures/http";
import { requireValue } from "./fixtures/required";
import { testSession } from "./fixtures/session";
import { FakeSocket, parseWsFrame, personalWorkspace, statusFrame } from "./fixtures/socket";
import { currentDb, registerFixtureHooks, initial } from "./vault.fixture";

registerFixtureHooks();

const syncSockets = () =>
  FakeSocket.instances.filter((socket) => socket.url.pathname === "/api/sync/socket");

function stubSelectiveSocket(
  workspaces: Workspace[],
  events: SyncEvent[],
  options: { asyncOpen?: boolean } = {},
) {
  FakeSocket.instances = [];
  const socketErrors: unknown[] = [];
  const handle = (sock: FakeSocket, data: string) => {
    if (data === "ping") {
      const selected = useVault.getState().selected;
      const version = events.filter((e) => e.item.id === selected).at(-1)?.version ?? 0;
      const page = selected ? { id: selected, version } : undefined;
      statusFrame(events.length, workspaces, page)
        .then((st) => sock.deliver(st))
        .catch((error: unknown) => {
          socketErrors.push(error);
        });
      return;
    }
    const parsed = parseWsFrame(data);
    if (parsed.type === "read") {
      const req = v.parse(streamRequestSchema, parsed);
      const list = req.pageId
        ? events.filter((e) => e.item.id === req.pageId && e.version > req.cursor)
        : events.filter((e) => e.cursor > req.cursor).map((e) => navigationEvent(e));
      sock.deliver({
        type: "history",
        id: req.id,
        history: { events: list, cursor: list.at(-1)?.version ?? req.cursor, more: false },
      });
      return;
    }
    const mutation = v.parse(mutationSchema, parsed);
    const ev = syncEvent(mutation.item, mutation.baseVersion + 1, events.length + 1);
    events.push(ev);
    sock.deliver({
      type: "saved",
      mutationId: mutation.id,
      cursor: ev.cursor,
      version: ev.version,
      previous: events.length - 1,
    });
  };
  vi.stubGlobal(
    "WebSocket",
    class extends FakeSocket {
      constructor(url: URL) {
        super(url, handle);
        if (options.asyncOpen) setTimeout(() => this.open(), 15);
      }
    },
  );
  return {
    latestSocket: () => requireValue(FakeSocket.instances.at(-1)),
    socketErrors,
  };
}

it("reconciles offline edits over WS with zero redundant HTTP calls and runs 1 iteration per edit", async () => {
  const w1 = personalWorkspace();
  await currentDb().meta.bulkPut([
    { key: "keyVersion", value: 1 },
    { key: "workspaces", value: [w1] },
    { key: `navigation-cursor:${w1.id}`, value: 0 },
  ]);
  const events: SyncEvent[] = [];
  const httpPaths: string[] = [];
  vi.stubGlobal("fetch", createRecordingTransitionFetch(httpPaths, [w1], events));
  const { latestSocket, socketErrors } = stubSelectiveSocket([w1], events, { asyncOpen: true });
  const item = { ...createItem(), title: "Existing" };
  await save(item);
  const firstMutationId = (await currentDb().queue.toArray())[0].id;
  useVault.setState({ session: testSession(), selected: item.id });
  const stop = subscribeVaultConnection();
  let onlineSpy: { mockRestore: () => void } | undefined;
  await withSocketErrorAggregation(
    socketErrors,
    () => {
      onlineSpy?.mockRestore();
      stop();
    },
    async () => {
      await expect.poll(() => useVault.getState().pending).toBe(0);
      expect(events[0].mutationId).toBe(firstMutationId);

      const conflictsSpy = vi.spyOn(currentDb(), "conflictsByVault");
      httpPaths.length = 0;
      await updatePage(item.id, { title: "Edited once" });
      await expect.poll(() => useVault.getState().pending).toBe(0);
      // Bounded negative observation window: assert no redundant HTTP pull or conflict scan fires after convergence.
      await new Promise((r) => setTimeout(r, 40));
      expect(httpPaths).toStrictEqual([]);
      expect(conflictsSpy.mock.calls).toHaveLength(1);

      let online = false;
      onlineSpy = vi.spyOn(navigator, "onLine", "get").mockImplementation(() => online);
      latestSocket().close(1006, "");
      await updatePage(item.id, { title: "Offline edit" });
      const offlineMutationId = (await currentDb().queue.toArray())[0].id;
      httpPaths.length = 0;
      conflictsSpy.mockClear();
      online = true;
      window.dispatchEvent(new Event("online"));
      await expect.poll(() => useVault.getState().pending).toBe(0);
      // Bounded negative observation window: assert reconnect sync triggers zero redundant HTTP calls or extra conflict scans.
      await new Promise((r) => setTimeout(r, 40));
      expect(httpPaths).toStrictEqual([]);
      expect(events.at(-1)?.mutationId).toBe(offlineMutationId);
      expect(conflictsSpy.mock.calls).toHaveLength(1);
      expect(socketErrors).toStrictEqual([]);
    },
  );
});

it("avoids redundant HTTP sync on workspace switch and ignores empty selected pageId", async () => {
  const w1 = personalWorkspace();
  const w2 = await newWorkspace(initial.bundle, initial.keys, "Team");
  const workspaces = [w1, w2];
  await currentDb().meta.bulkPut([
    { key: "keyVersion", value: 1 },
    { key: "workspaces", value: workspaces },
    { key: `navigation-cursor:${w1.id}`, value: 0 },
    { key: `navigation-cursor:${w2.id}`, value: 0 },
  ]);
  const httpPaths: string[] = [];
  vi.stubGlobal("fetch", createWorkspacesOrEmptyFetch(httpPaths, workspaces));
  const { latestSocket, socketErrors } = stubSelectiveSocket(workspaces, [], { asyncOpen: true });
  const session = testSession();
  useVault.setState({ session, workspaceId: w1.id });
  const stop = subscribeVaultConnection();
  await withSocketErrorAggregation(socketErrors, stop, async () => {
    await expect.poll(() => latestSocket().readyState).toBe(1);
    httpPaths.length = 0;
    await switchWorkspace(w2.id);
    // Bounded negative observation window: assert workspace switch triggers zero redundant HTTP requests.
    await new Promise((r) => setTimeout(r, 60));
    expect(httpPaths).toStrictEqual([]);

    const sentBefore = latestSocket().sent.length;
    useVault.setState({ selected: "" });
    // Bounded negative observation window: assert empty selected pageId emits no WS read frame.
    await new Promise((r) => setTimeout(r, 50));
    const reads = latestSocket()
      .sent.slice(sentBefore)
      .filter((frame) => frame.includes('"type":"read"'));
    expect(reads).toStrictEqual([]);

    const beforeApproval = requireValue(syncSockets().at(-1));
    const countBeforeApproval = syncSockets().length;
    useVault.setState({
      approvalRequest: {
        userId: initial.bundle.id,
        deviceId: crypto.randomUUID(),
        fingerprint: "fp-1",
        nonce: "nonce-1",
      },
    });
    expect(beforeApproval.readyState).toBe(3);
    expect(syncSockets()).toHaveLength(countBeforeApproval);
    useVault.setState({ approvalRequest: undefined });
    await expect.poll(() => syncSockets().length).toBe(countBeforeApproval + 1);
    await expect.poll(() => requireValue(syncSockets().at(-1)).readyState).toBe(1);

    const beforeLock = requireValue(syncSockets().at(-1));
    const countBeforeLock = syncSockets().length;
    await lockVault();
    expect(beforeLock.readyState).toBe(3);
    expect(syncSockets()).toHaveLength(countBeforeLock);
    await openVault(initial.recoveryKey);
    useVault.setState({ session });
    await expect.poll(() => syncSockets().length).toBe(countBeforeLock + 1);
    await expect.poll(() => requireValue(syncSockets().at(-1)).readyState).toBe(1);
    expect(socketErrors).toStrictEqual([]);
  });
});

it("isolates invalid WS updates, handles out-of-order/duplicate navigation, and merges WS 409 conflicts", async () => {
  const w1 = personalWorkspace();
  await currentDb().meta.bulkPut([
    { key: "keyVersion", value: 1 },
    { key: "workspaces", value: [w1] },
    { key: `navigation-cursor:${w1.id}`, value: 0 },
  ]);
  const key = requireValue(initial.keys.get(w1.id));
  const item = { ...createItem(), title: "Base" };
  const page = loadPage(item, item.id);
  const baseEncrypted = await encryptItem(key, w1.id, 1, item.id, snapshotPage(page));
  editPage(page, { ...item, favorite: true });
  const remoteV2 = await encryptItem(key, w1.id, 1, item.id, snapshotPage(page));
  page.doc.destroy();

  const other = { ...createItem(), title: "Other" };
  const otherNav = await encryptPageMetadata(
    key,
    { id: other.id, vaultId: w1.id, keyVersion: 1, deleted: false },
    v.parse(pageMetadata, other),
  );
  const otherEv1 = await encryptItem(key, w1.id, 1, other.id, other, false, otherNav);
  const navEvents = [
    syncEvent(baseEncrypted, 1, 1),
    syncEvent(otherEv1, 1, 2),
    syncEvent({ ...otherEv1, revisionId: crypto.randomUUID() }, 2, 3),
  ];
  await currentDb().apply(navEvents[0]);
  useVault.setState({ selected: item.id });
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json({ events: [], cursor: 0, more: false })),
  );

  let serverVersion = 2;
  let currentRemote: EncryptedItem = remoteV2;
  const { getSocket, socketErrors } = installConflictWs(w1, item.id, navEvents, {
    getState: () => ({ serverVersion, currentRemote }),
    advance: (next) => {
      currentRemote = next;
      serverVersion++;
      return { cursor: 4, version: serverVersion };
    },
  });
  useVault.setState({ session: testSession() });
  const stop = subscribeVaultConnection();
  const sock = getSocket();
  sock.open();
  await withSocketErrorAggregation(socketErrors, stop, async () => {
    await expect.poll(async () => (await currentDb().items.get(item.id))?.version).toBe(2);
    sock.deliver({ type: "update", event: navigationEvent(navEvents[2]), previous: 2 });
    sock.deliver({ type: "update", event: navigationEvent(navEvents[1]), previous: 1 });
    sock.deliver({ type: "update", event: navigationEvent(navEvents[1]), previous: 1 });
    await expect
      .poll(async () => (await currentDb().meta.get(`navigation-cursor:${w1.id}`))?.value)
      .toBe(3);

    const forged = { ...remoteV2, revisionId: crypto.randomUUID() };
    sock.deliver({ type: "update", event: syncEvent(forged, 3, 4), previous: 3 });
    await expect.poll(() => useVault.getState().error).toContain("隔離");
    expect((await currentDb().items.get(item.id))?.item).toStrictEqual(remoteV2);

    await updatePage(item.id, { title: "Merged local title" });
    await expect.poll(() => useVault.getState().pending).toBe(0);
    expect(useVault.getState().items.find((p) => p.id === item.id)).toMatchObject({
      title: "Merged local title",
      favorite: true,
    });
    expect(socketErrors).toStrictEqual([]);
  });
});

function installConflictWs(
  w1: Workspace,
  itemId: string,
  navEvents: SyncEvent[],
  state: {
    getState: () => { serverVersion: number; currentRemote: EncryptedItem };
    advance: (next: EncryptedItem) => { cursor: number; version: number };
  },
) {
  FakeSocket.instances = [];
  const socketErrors: unknown[] = [];
  const handle = (sock: FakeSocket, data: string) => {
    if (data === "ping") {
      statusFrame(1, [w1], { id: itemId, version: 1 })
        .then((st) => sock.deliver(st))
        .catch((error: unknown) => {
          socketErrors.push(error);
        });
      return;
    }
    const parsed = parseWsFrame(data);
    if (parsed.type === "read") {
      const req = v.parse(streamRequestSchema, parsed);
      const { serverVersion, currentRemote } = state.getState();
      const events = req.pageId
        ? [syncEvent(currentRemote, serverVersion, serverVersion)]
        : navEvents.filter((e) => e.cursor > req.cursor).map((e) => navigationEvent(e));
      const cursor = req.pageId ? serverVersion : (events.at(-1)?.cursor ?? req.cursor);
      sock.deliver({ type: "history", id: req.id, history: { events, cursor, more: false } });
      return;
    }
    const m = v.parse(mutationSchema, parsed);
    const { serverVersion, currentRemote } = state.getState();
    if (m.baseVersion !== serverVersion) {
      sock.deliver({
        type: "error",
        mutationId: m.id,
        status: 409,
        data: { item: currentRemote, version: serverVersion },
      });
      return;
    }
    const next = state.advance(m.item);
    sock.deliver({ type: "saved", mutationId: m.id, ...next, previous: 3 });
  };
  vi.stubGlobal(
    "WebSocket",
    class extends FakeSocket {
      constructor(url: URL) {
        super(url, handle);
      }
    },
  );
  return {
    getSocket: () => requireValue(FakeSocket.instances.at(-1)),
    socketErrors,
  };
}

it("recovers from 422 during hydratePages on remove and preserves outbox across 401/lock", async () => {
  const w1 = personalWorkspace();
  const key = requireValue(initial.keys.get(w1.id));
  const uncached = { ...createItem(), title: "Uncached page" };
  const nav = await encryptPageMetadata(
    key,
    { id: uncached.id, vaultId: w1.id, keyVersion: 1, deleted: false },
    v.parse(pageMetadata, uncached),
  );
  const remoteItem = await encryptItem(key, w1.id, 1, uncached.id, uncached, false, nav);
  await currentDb().meta.bulkPut([
    { key: "keyVersion", value: 1 },
    { key: "workspaces", value: [w1] },
    { key: `navigation-cursor:${w1.id}`, value: 1 },
    {
      key: `navigation:${w1.id}:${uncached.id}`,
      value: navigationEvent(syncEvent(remoteItem, 1, 1)),
    },
  ]);
  useVault.setState({
    items: [uncached],
    uncachedPages: new Set([uncached.id]),
    session: testSession(),
  });

  const sessionState = { expired: false };
  const httpPaths: string[] = [];
  vi.stubGlobal("fetch", createExpiringSessionFetch(httpPaths, w1, sessionState));
  FakeSocket.instances = [];
  const socketErrors: unknown[] = [];
  const handle = createHydrateRefreshWsHandler(w1, uncached.id, remoteItem, socketErrors);
  vi.stubGlobal(
    "WebSocket",
    class extends FakeSocket {
      constructor(url: URL) {
        super(url, handle);
      }
    },
  );
  const stop = subscribeVaultConnection();
  const sock = requireValue(FakeSocket.instances.at(0));
  sock.open();
  await withSocketErrorAggregation(socketErrors, stop, async () => {
    await remove(uncached);
    expect(useVault.getState().uncachedPages.has(uncached.id)).toBe(false);
    expect(httpPaths).toContain("/api/keys");
    expect((await currentDb().meta.get("keyVersion"))?.value).toBe(2);

    const savedQueue = await currentDb().queue.toArray();
    sessionState.expired = true;
    sock.close(1008, "SESSION_EXPIRED");
    await expect.poll(() => useVault.getState().session).toBeNull();
    expect(useVault.getState().syncStatus).toBe("この端末に保存");
    expect(await currentDb().queue.toArray()).toStrictEqual(savedQueue);

    expect(savedQueue).toHaveLength(1);
    await lockVault();
    await openVault(initial.recoveryKey);
    expect(await currentDb().queue.toArray()).toStrictEqual(savedQueue);
    expect(socketErrors).toStrictEqual([]);
  });
});

async function withSocketErrorAggregation(
  socketErrors: readonly unknown[],
  cleanup: () => void,
  run: () => Promise<void>,
) {
  try {
    await run();
  } catch (error) {
    rethrowWithSocketErrors(error, socketErrors);
  } finally {
    cleanup();
  }
}

function rethrowWithSocketErrors(error: unknown, socketErrors: readonly unknown[]): never {
  if (socketErrors.length > 0) {
    throw new AggregateError([error, ...socketErrors], "Test failed with WebSocket errors", {
      cause: error,
    });
  }
  throw error;
}

function createRecordingTransitionFetch(
  httpPaths: string[],
  workspaces: ReturnType<typeof personalWorkspace>[],
  events: SyncEvent[],
) {
  const routed = routeFetch(
    {
      "/api/keys": () => Response.json({ bundle: initial.bundle, version: 1 }),
      "/api/workspaces": () => Response.json(workspaces),
    },
    (path) => syncPullResponse(path, events),
  );
  return vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    httpPaths.push(requestPath(input));
    return routed(input, init);
  });
}

function createWorkspacesOrEmptyFetch(
  httpPaths: string[],
  workspaces: ReturnType<typeof personalWorkspace>[],
) {
  return vi.fn(async (input: string | URL | Request) => {
    const path = requestPath(input);
    httpPaths.push(path);
    return Response.json(path === "/api/workspaces" ? workspaces : { events: [], cursor: 0 });
  });
}

function createExpiringSessionFetch(
  httpPaths: string[],
  w1: ReturnType<typeof personalWorkspace>,
  sessionState: { expired: boolean },
) {
  return vi.fn(async (input: string | URL | Request) => {
    const path = requestPath(input);
    httpPaths.push(path);
    if (sessionState.expired) return Response.json({ error: "SESSION_EXPIRED" }, { status: 401 });
    if (path === "/api/keys") return Response.json({ bundle: initial.bundle, version: 2 });
    if (path === "/api/workspaces") return Response.json([w1]);
    return Response.json({ events: [], cursor: 1, more: false });
  });
}

function createHydrateRefreshWsHandler(
  w1: ReturnType<typeof personalWorkspace>,
  uncachedId: string,
  remoteItem: EncryptedItem,
  socketErrors: unknown[],
) {
  let hydrateAttempts = 0;
  return (sock: FakeSocket, data: string) => {
    if (data === "ping") {
      statusFrame(1, [w1])
        .then((st) => sock.deliver(st))
        .catch((error: unknown) => {
          socketErrors.push(error);
        });
      return;
    }
    const parsed = parseWsFrame(data);
    if (parsed.type === "read") {
      const req = v.parse(streamRequestSchema, parsed);
      if (req.pageId === uncachedId && ++hydrateAttempts === 1) {
        sock.deliver({
          type: "error",
          readId: req.id,
          status: 422,
          data: { error: "KEY_REFRESH_REQUIRED" },
        });
        return;
      }
      const events =
        req.pageId === uncachedId && req.cursor === 0 ? [syncEvent(remoteItem, 1, 1)] : [];
      sock.deliver({
        type: "history",
        id: req.id,
        history: { events, cursor: events.length ? 1 : req.cursor, more: false },
      });
    }
  };
}

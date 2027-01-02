import * as v from "valibot";
import { beforeEach, expect, it, vi } from "vite-plus/test";
import { type D1ItemRepository } from "../../../../packages/db/src/index";
import {
  PQ_REVIEW,
  PQ_SUITE,
  WORKSPACE_GRANT_SUITE,
  pageSocketMessageSchema,
  pageMetadataSchema,
} from "../../../../packages/shared/src/index";
import { workerEnv, unavailable } from "../../../../tests/fixtures/cloudflare";
import { encryptedItem, syncEvent } from "../../../../tests/fixtures/encrypted";
import legacy from "../../../../tests/fixtures/legacy-backup.json";
import { requireValue } from "../../../../tests/fixtures/required";
import { type Env } from "../index";
const userId = legacy.bundle.id;
const pageId = crypto.randomUUID();
const session = vi.fn(async (id: string) => id === "approved");
const notesVault = { ...legacy.bundle.vaults[0], userId, deleted: false };
const roomMutationVault = vi.fn(async (id: string) => ({
  approved: Number(id === "approved"),
  vault: notesVault,
}));
const approvedRoomRecipients = vi.fn(
  async (scope: { userId: string; workspaceId?: string }, ids: string[], source?: string) => [
    ...(source === "approved" ? [{ id: null }] : []),
    ...ids
      .filter((id) => id !== "revoked")
      .map((id) => ({ id, membershipId: scope.workspaceId ? userId : undefined })),
  ],
);
const push = vi.fn(
  async (
    _userId: string,
    mutation: { item: ReturnType<typeof encryptedItem> },
  ): ReturnType<D1ItemRepository["push"]> => ({
    ok: true as const,
    event: syncEvent(mutation.item),
    navigationPrevious: null,
  }),
);
const readHistory = vi.fn(
  async (_user: string, cursor: number, _workspace?: string, _page?: string) => ({
    events: [],
    cursor,
    more: false,
  }),
);
const roomAccount = vi.fn(async (_session: string) => ({
  bundle: legacy.bundle,
  ownerId: userId,
  bundleVersion: 1,
}));
const workspaces = [{ id: legacy.bundle.vaults[0].id, ownerId: userId, metadata: null }];
vi.mock("@veylo/db", () => ({
  D1AccountRepository: class {
    approvedRoomSession = session;
    approvedRoomMembership = async (id: string) => (id === "approved" ? userId : undefined);
    roomMutationVault = roomMutationVault;
    approvedRoomRecipients = approvedRoomRecipients;
    roomAccount = roomAccount;
    listWorkspaces = vi.fn(async () => workspaces);
  },
  D1ItemRepository: class {
    push = push;
    pullStream = readHistory;
    head = vi.fn(async () => 7);
  },
}));
const { PageRoom } = await import("./page-room");
function parseMessage(message: string) {
  return v.parse(pageSocketMessageSchema, JSON.parse(message));
}
function parseError(message: string) {
  const parsed = parseMessage(message);
  if (parsed.type !== "error") throw new Error("Expected a sync error");
  return parsed;
}
function socket(
  sessionId = "approved",
  sessionExpiresAt = Date.now() + 7 * 86400000,
  cursorNotifications = true,
  scope?: { workspaceId?: string; subscribedPage?: string; selection?: number },
) {
  let attachment: unknown = {
    sessionId,
    userId,
    pageId: scope ? "scope" : pageId,
    sessionExpiresAt,
    cursorNotifications,
    selective: !!scope,
    ...scope,
  };
  return {
    send: vi.fn<(message: string) => void>(),
    close: vi.fn(),
    deserializeAttachment: () => attachment,
    serializeAttachment: vi.fn((value: unknown) => {
      attachment = value;
    }),
  };
}
let sender: ReturnType<typeof socket>;
let peer: ReturnType<typeof socket>;
let revoked: ReturnType<typeof socket>;
let env: Env;
let room: InstanceType<typeof PageRoom>;
beforeEach(() => {
  session.mockClear();
  roomMutationVault.mockClear();
  approvedRoomRecipients.mockClear();
  push.mockClear();
  readHistory.mockClear();
  sender = socket();
  peer = socket();
  revoked = socket("revoked");
  env = workerEnv({
    PAGES: { get: unavailable, idFromName: (name: string) => name },
    RATE_LIMITER: { limit: vi.fn(async () => ({ success: true })) },
  });
  room = new PageRoom(
    {
      id: { equals: (name: string) => name === `${userId}:${pageId}` },
      getWebSockets: () => [sender, peer, revoked],
      acceptWebSocket: unavailable,
    },
    env,
  );
});
function scopedRoom(sockets: ReturnType<typeof socket>[]) {
  return new PageRoom(
    {
      id: { equals: (name: string) => name === `personal:${userId}` },
      getWebSockets: () => sockets,
      acceptWebSocket: unavailable,
    },
    env,
  );
}
it("reads history, preserves the latest selection and stops broadcasting after unsubscribe", async () => {
  const selective = socket("approved", Date.now() + 3600000, false, {});
  room = scopedRoom([selective, sender]);
  const read = (page: string | null, selection: number) =>
    room.webSocketMessage(
      selective,
      JSON.stringify({ type: "read", id: crypto.randomUUID(), cursor: 0, pageId: page, selection }),
    );
  await read(pageId, 2);
  expect(readHistory).toHaveBeenCalledWith(userId, 0, undefined, pageId);
  await read(null, 3);
  await read(pageId, 1);
  const change = mutation();
  await room.webSocketMessage(sender, writeFrame(change));
  expect(selective.send.mock.calls.map(([data]) => parseMessage(data).type)).toStrictEqual([
    "history",
    "history",
    "history",
  ]);
  await room.webSocketMessage(
    sender,
    JSON.stringify({ type: "read", id: crypto.randomUUID(), cursor: 0 }),
  );
  expect(parseError(requireValue(sender.send.mock.calls.at(-1))[0]).status).toBe(403);
});
it("delivers a body-only save while the initial selected-page history read is pending", async () => {
  const author = socket("approved", Date.now() + 3600000, false, {});
  const reader = socket("approved", Date.now() + 3600000, false, {});
  room = scopedRoom([author, reader]);
  const historyStarted = Promise.withResolvers<void>();
  const releaseHistory = Promise.withResolvers<void>();
  readHistory.mockImplementationOnce(async (_user, cursor) => {
    historyStarted.resolve();
    await releaseHistory.promise;
    return { events: [], cursor, more: false };
  });
  const readId = crypto.randomUUID();
  const reading = room.webSocketMessage(
    reader,
    JSON.stringify({ type: "read", id: readId, cursor: 0, pageId, selection: 1 }),
  );
  await historyStarted.promise;
  const change = mutation();
  try {
    await room.webSocketMessage(author, writeFrame(change));
    expect(author.send.mock.calls.map(([data]) => parseMessage(data))).toStrictEqual([
      { type: "saved", mutationId: change.id, version: 1, cursor: 1 },
    ]);
    expect(reader.send.mock.calls.map(([data]) => parseMessage(data))).toStrictEqual([
      { type: "update", event: syncEvent(change.item) },
    ]);
  } finally {
    releaseHistory.resolve();
    await reading;
  }
  expect(reader.send.mock.calls.map(([data]) => parseMessage(data))).toStrictEqual([
    { type: "update", event: syncEvent(change.item) },
    { type: "history", id: readId, history: { events: [], cursor: 0, more: false } },
  ]);
});
it("a selective save acknowledges only the version and routes a title independently from the body", async () => {
  const change = mutation();
  change.item.navigation = v.parse(pageMetadataSchema, legacy.bundle.vaults[0].master);
  const author = socket("approved", Date.now() + 3600000, false, {});
  const same = socket("approved", Date.now() + 3600000, false, { subscribedPage: pageId });
  const other = socket("other", Date.now() + 3600000, false, {});
  room = scopedRoom([author, same, other]);
  push.mockResolvedValueOnce({ ok: true, event: syncEvent(change.item), navigationPrevious: 0 });
  await room.webSocketMessage(author, writeFrame(change));
  expect(parseMessage(author.send.mock.calls[0][0])).toStrictEqual({
    type: "saved",
    mutationId: change.id,
    version: 1,
    cursor: 1,
    previous: 0,
  });
  expect(parseMessage(same.send.mock.calls[0][0])).toMatchObject({
    type: "update",
    event: { item: change.item },
  });
  expect(parseMessage(other.send.mock.calls[0][0])).toMatchObject({
    type: "update",
    event: { page: { id: pageId, navigation: change.item.navigation } },
  });
});
it("encrypted workspace changes refresh an approved scope and ignore outdated sessions", async () => {
  const selective = socket("approved", Date.now() + 3600000, false, { subscribedPage: pageId });
  const expired = socket("approved", Date.now() - 1, false, {});
  const stale = socket("revoked", Date.now() + 3600000, false, {});
  room = scopedRoom([selective, expired, peer, stale]);
  const notify = (sessionId: string) =>
    room.fetch(
      new Request("https://internal/scope", {
        method: "POST",
        body: JSON.stringify({
          type: "workspace",
          sessionId,
          userId,
          pageId: "scope",
          sessionExpiresAt: Date.now() + 10000,
        }),
      }),
    );
  expect((await notify("revoked")).status).toBe(403);
  expect((await notify("approved")).status).toBe(204);
  expect(parseMessage(selective.send.mock.calls[0][0])).toMatchObject({
    type: "status",
    cursor: 7,
    page: { id: pageId, version: 7 },
    workspaceList: workspaces,
  });
  expect(expired.close).toHaveBeenCalledWith(1008, "SESSION_EXPIRED");
  expect(stale.send).not.toHaveBeenCalled();
  expect(stale.close).toHaveBeenCalledWith(1008, "SESSION_EXPIRED");
  expect(approvedRoomRecipients).toHaveBeenCalledTimes(1);
  expect(peer.send).not.toHaveBeenCalled();
});
const mutation = () => {
  const item = encryptedItem({ id: pageId, vaultId: legacy.bundle.vaults[0].id });
  return { id: item.revisionId, baseVersion: 0, item };
};
function writeFrame(change: ReturnType<typeof mutation>) {
  return JSON.stringify(PQ_REVIEW ? { suite: PQ_SUITE, mutation: change } : change);
}
it.runIf(PQ_REVIEW)(
  "WebSocket writes require the current suite even on existing connections",
  async () => {
    const change = mutation();
    for (const payload of [change, { suite: "unknown", mutation: change }]) {
      const stale = socket();
      await room.webSocketMessage(stale, JSON.stringify(payload));
      expect(stale.close).toHaveBeenCalledWith(1008, "CLIENT_UPDATE_REQUIRED");
      expect(push).not.toHaveBeenCalled();
    }
  },
);
it("WebSocket writes persist before ack and broadcast, and exclude revoked recipients", async () => {
  const change = mutation();
  await room.webSocketMessage(sender, writeFrame(change));
  expect(push).toHaveBeenCalledWith(userId, change, userId);
  expect(sender.send.mock.calls.map(([data]) => parseMessage(data).type)).toStrictEqual(["ack"]);
  expect(session).not.toHaveBeenCalled();
  expect(roomMutationVault).toHaveBeenCalledTimes(1);
  const message = parseMessage(peer.send.mock.calls[0][0]);
  expect(message).toStrictEqual({ type: "event", event: syncEvent(change.item) });
  expect(revoked.send).not.toHaveBeenCalled();
  expect(revoked.close).toHaveBeenCalledWith(1008, "SESSION_EXPIRED");
});
it("a save with only the sending socket needs no recipient lookup", async () => {
  room = new PageRoom(
    { id: { equals: () => true }, getWebSockets: () => [sender], acceptWebSocket: unavailable },
    env,
  );
  await room.webSocketMessage(sender, writeFrame(mutation()));
  expect(parseMessage(requireValue(sender.send.mock.calls[0])[0]).type).toBe("ack");
  expect(approvedRoomRecipients).not.toHaveBeenCalled();
});
it("a sender disconnecting during ACK does not suppress delivery to approved peers", async () => {
  const change = mutation();
  sender.send.mockImplementationOnce(() => {
    throw new Error("socket closed");
  });
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    await room.webSocketMessage(sender, writeFrame(change));
    expect(push).toHaveBeenCalledTimes(1);
    expect(sender.send).toHaveBeenCalledTimes(1);
    expect(parseMessage(requireValue(peer.send.mock.calls[0])[0])).toStrictEqual({
      type: "event",
      event: syncEvent(change.item),
    });
    expect(revoked.send).not.toHaveBeenCalled();
  } finally {
    log.mockRestore();
  }
});
const notify = (id: string, sessionId: string) =>
  room.fetch(
    new Request(`https://internal/${id}`, {
      method: "POST",
      body: JSON.stringify({
        pageId: id,
        userId,
        sessionId,
        sessionExpiresAt: Date.now() + 3600000,
        cursor: 42,
      }),
    }),
  );
it("HTTP notifications use the same page room and check both sessions before sending a cursor", async () => {
  expect((await notify(pageId, "approved")).status).toBe(204);
  expect(peer.send.mock.calls.map(([data]) => parseMessage(data))).toStrictEqual([
    { type: "sync", pageId, cursor: 42 },
  ]);
  expect(revoked.send).not.toHaveBeenCalled();
  expect(session).not.toHaveBeenCalled();
  expect(approvedRoomRecipients).toHaveBeenCalledTimes(1);
  expect((await notify(crypto.randomUUID(), "approved")).status).toBe(403);
  expect((await notify(pageId, "expired")).status).toBe(403);
  expect(peer.send).toHaveBeenCalledTimes(1);
});
it("HTTP notifications reconnect older clients and skip D1 for an empty room", async () => {
  const older = socket("approved", Date.now() + 3600000, false);
  const peers = [older];
  room = new PageRoom(
    { id: { equals: () => true }, getWebSockets: () => peers, acceptWebSocket: unavailable },
    env,
  );
  expect((await notify(pageId, "approved")).status).toBe(204);
  expect(older.close).toHaveBeenCalledWith(1012, "SYNC_REQUIRED");
  expect(older.send).not.toHaveBeenCalled();
  peers.pop();
  approvedRoomRecipients.mockClear();
  expect((await notify(pageId, "approved")).status).toBe(204);
  expect(approvedRoomRecipients).not.toHaveBeenCalled();
  expect(session).not.toHaveBeenCalled();
});
it("expired session attachments cannot write or receive WebSocket events", async () => {
  const expired = socket("approved", Date.now() - 1);
  await room.webSocketMessage(expired, writeFrame(mutation()));
  expect(expired.close).toHaveBeenCalledWith(1008, "SESSION_EXPIRED");
  expect(push).not.toHaveBeenCalled();
  room = new PageRoom(
    {
      id: { equals: () => true },
      getWebSockets: () => [expired, peer],
      acceptWebSocket: unavailable,
    },
    env,
  );
  expired.close.mockClear();
  await room.webSocketMessage(sender, writeFrame(mutation()));
  expect(expired.close).toHaveBeenCalledWith(1008, "SESSION_EXPIRED");
  expect(expired.send).not.toHaveBeenCalled();
  expect(peer.send).toHaveBeenCalledTimes(1);
});
it("broadcasts to more than 100 distinct sessions with one authorization query", async () => {
  const ids = Array.from({ length: 120 }, (_, index) => `peer-${index}`);
  const peers = ids.map((id) => socket(id));
  room = new PageRoom(
    {
      id: { equals: () => true },
      getWebSockets: () => [...peers, revoked],
      acceptWebSocket: unavailable,
    },
    env,
  );
  await room.webSocketMessage(sender, writeFrame(mutation()));
  expect(approvedRoomRecipients).toHaveBeenCalledTimes(1);
  expect(approvedRoomRecipients).toHaveBeenCalledWith(
    expect.objectContaining({ userId }),
    [...ids, "revoked"],
    undefined,
  );
  expect(roomMutationVault).toHaveBeenCalledTimes(1);
  for (const candidatePeer of peers) expect(candidatePeer.send).toHaveBeenCalledTimes(1);
  expect(revoked.send).not.toHaveBeenCalled();
});
it("rejects cross-page writes, expired sessions, malformed frames and oversized messages", async () => {
  const change = mutation();
  await room.webSocketMessage(
    sender,
    writeFrame({ ...change, item: { ...change.item, id: crypto.randomUUID() } }),
  );
  expect(parseError(sender.send.mock.calls[0][0]).status).toBe(403);
  expect(push).not.toHaveBeenCalled();
  await room.webSocketMessage(revoked, writeFrame(change));
  expect(revoked.close).toHaveBeenCalledWith(1008, "SESSION_EXPIRED");
  await room.webSocketMessage(sender, "{");
  expect(parseError(requireValue(sender.send.mock.calls.at(-1))[0]).status).toBe(400);
  await room.webSocketMessage(sender, "あ".repeat(366666) + "ab");
  expect(sender.close).not.toHaveBeenCalled();
  await room.webSocketMessage(sender, "あ".repeat(366667));
  expect(sender.close).toHaveBeenCalledWith(1009, "MESSAGE_TOO_LARGE");
});
it("revalidates idle sessions on ping and rate limits WebSocket frames", async () => {
  await room.webSocketMessage(sender, "ping");
  expect(sender.send).toHaveBeenCalledWith("pong");
  expect(session).toHaveBeenCalledWith("approved", userId, undefined);
  requireValue(env.RATE_LIMITER).limit = vi.fn(async () => ({ success: false }));
  await room.webSocketMessage(sender, writeFrame(mutation()));
  expect(sender.close).toHaveBeenCalledWith(1008, "RATE_LIMITED");
  expect(push).not.toHaveBeenCalled();
});
it("rejects unknown vault keys and retains precise CAS conflicts for client merging", async () => {
  const change = mutation();
  await room.webSocketMessage(
    sender,
    writeFrame({ ...change, item: { ...change.item, keyVersion: 999 } }),
  );
  expect(parseError(sender.send.mock.calls[0][0]).status).toBe(422);
  expect(push).not.toHaveBeenCalled();
  push.mockResolvedValueOnce({ ok: false, item: change.item, version: 2 });
  await room.webSocketMessage(sender, writeFrame(change));
  expect(parseMessage(requireValue(sender.send.mock.calls.at(-1))[0])).toMatchObject({
    type: "error",
    mutationId: change.id,
    status: 409,
    data: { item: change.item, version: 2 },
  });
  expect(peer.send).not.toHaveBeenCalled();
});
it("rejects retired WebSocket write keys, including rotations racing with persistence", async () => {
  const change = mutation();
  const rotated = { ...legacy.bundle.vaults[0], userId, deleted: false, keyVersion: 2 };
  roomMutationVault.mockResolvedValueOnce({ approved: 1, vault: rotated });
  await room.webSocketMessage(sender, writeFrame(change));
  expect(parseError(requireValue(sender.send.mock.calls.at(-1))[0]).status).toBe(422);
  expect(push).not.toHaveBeenCalled();
  push.mockRejectedValueOnce(new Error("KEY_REFRESH_REQUIRED"));
  await room.webSocketMessage(sender, writeFrame(change));
  expect(parseError(requireValue(sender.send.mock.calls.at(-1))[0]).status).toBe(422);
  expect(peer.send).not.toHaveBeenCalled();
});
it("logs only fixed failure codes for WebSocket writes, broadcasts and connection errors", async () => {
  const change = mutation();
  const failure = new Error(
    `Failed query: insert into items values (?, ?, ?)\nparams: ${userId},${pageId},${JSON.stringify(change.item)}`,
    { cause: new Error("private database diagnostic") },
  );
  const logged = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    push.mockRejectedValueOnce(failure);
    await room.webSocketMessage(sender, writeFrame(change));
    expect(parseMessage(sender.send.mock.calls[0][0])).toMatchObject({
      status: 500,
      data: { error: "SYNC_FAILED" },
    });
    expect(sender.send.mock.calls[0][0]).not.toContain(failure.message);
    peer.send.mockImplementationOnce(() => {
      throw failure;
    });
    await room.webSocketMessage(sender, writeFrame(mutation()));
    expect(peer.close).toHaveBeenCalledWith(1011, "CONNECTION_FAILED");
    room.webSocketError(sender, failure);
    expect(sender.close).toHaveBeenCalledWith(1011, "CONNECTION_FAILED");
    expect(logged.mock.calls.map(([entry]): unknown => JSON.parse(String(entry)))).toStrictEqual([
      expect.objectContaining({
        level: "error",
        operation: "ws_push",
        error_code: "WS_SYNC_FAILED",
        app_version: expect.stringMatching(/^\d+\.\d+\.\d+$/) as unknown,
        environment: "development",
        correlation_id: expect.stringMatching(/^[0-9a-f-]{36}$/) as unknown,
        status: 500,
      }),
      expect.objectContaining({
        level: "error",
        operation: "ws_broadcast",
        error_code: "WS_BROADCAST_FAILED",
        app_version: expect.stringMatching(/^\d+\.\d+\.\d+$/) as unknown,
        environment: "development",
        correlation_id: expect.stringMatching(/^[0-9a-f-]{36}$/) as unknown,
      }),
      expect.objectContaining({
        level: "error",
        operation: "ws_connection",
        error_code: "WS_CONNECTION_FAILED",
        app_version: expect.stringMatching(/^\d+\.\d+\.\d+$/) as unknown,
        environment: "development",
        correlation_id: expect.stringMatching(/^[0-9a-f-]{36}$/) as unknown,
      }),
    ]);
    const combinedLogs = logged.mock.calls.map(([entry]) => String(entry)).join("\n");
    for (const secret of [
      failure.message,
      "private database diagnostic",
      userId,
      pageId,
      change.item.content.data,
    ]) {
      expect(combinedLogs).not.toContain(secret);
    }
  } finally {
    logged.mockRestore();
  }
});

it("closes hibernated per-page workspace sockets and revokes unauthorized non-selective workspace sockets", async () => {
  const workspaceId = crypto.randomUUID();
  const legacySocket = socket("approved", Date.now() + 3600000, false);
  legacySocket.serializeAttachment({
    sessionId: "approved",
    userId,
    pageId,
    workspaceId,
    sessionExpiresAt: Date.now() + 3600000,
    cursorNotifications: true,
    selective: false,
  });
  room = new PageRoom(
    {
      id: { equals: (name: string) => name === `${workspaceId}:${pageId}` },
      getWebSockets: () => [legacySocket],
      acceptWebSocket: unavailable,
    },
    env,
  );
  await room.webSocketMessage(legacySocket, "ping");
  expect(legacySocket.close).toHaveBeenCalledWith(1012, "SYNC_REQUIRED");
  expect(legacySocket.send).not.toHaveBeenCalled();

  const nonSelective = socket("revoked", Date.now() + 3600000, false);
  nonSelective.serializeAttachment({
    sessionId: "revoked",
    userId,
    pageId: "scope",
    workspaceId,
    membershipId: userId,
    workspaceSuite: WORKSPACE_GRANT_SUITE,
    sessionExpiresAt: Date.now() + 3600000,
    selective: false,
  });
  room = new PageRoom(
    {
      id: { equals: (name: string) => name === `workspace:${workspaceId}` },
      getWebSockets: () => [nonSelective],
      acceptWebSocket: unavailable,
    },
    env,
  );
  const response = await room.fetch(
    new Request("https://internal/scope", {
      method: "POST",
      body: JSON.stringify({
        type: "workspace",
        sessionId: "approved",
        userId,
        workspaceId,
        pageId: "scope",
        sessionExpiresAt: Date.now() + 10000,
      }),
    }),
  );
  expect(response.status).toBe(204);
  expect(nonSelective.close).toHaveBeenCalledWith(4004, "WORKSPACE_ACCESS_CHANGED");
});
it("hibernated workspace sockets cannot inherit a new membership on the same session", async () => {
  const workspaceId = crypto.randomUUID();
  const base = {
    sessionId: "approved",
    userId,
    workspaceId,
    pageId: "scope",
    selective: true,
    sessionExpiresAt: Date.now() + 60000,
  };
  const current = { ...base, membershipId: userId, workspaceSuite: WORKSPACE_GRANT_SUITE };
  const old = { ...current, membershipId: crypto.randomUUID() };
  const sockets = [base, { ...current, workspaceSuite: "obsolete" }, old, current].map(
    (attachment) => {
      const peerSocket = socket();
      peerSocket.serializeAttachment(attachment);
      return peerSocket;
    },
  );
  const [legacyScope, wrongSuite, previous, active] = sockets;
  room = new PageRoom(
    {
      id: { equals: (name: string) => name === `workspace:${workspaceId}` },
      getWebSockets: () => sockets,
      acceptWebSocket: unavailable,
    },
    env,
  );
  const response = await room.fetch(
    new Request("https://internal/scope", {
      method: "POST",
      body: JSON.stringify({ ...base, itemId: pageId, cursor: 42 }),
    }),
  );
  expect(response.status).toBe(204);
  expect(parseMessage(active.send.mock.calls[0][0])).toMatchObject({ type: "sync", cursor: 42 });
  expect(previous.close).toHaveBeenCalledWith(4004, "WORKSPACE_ACCESS_CHANGED");
  for (const stale of [legacyScope, wrongSuite]) {
    expect(stale.close).toHaveBeenCalledWith(1012, "SYNC_REQUIRED");
    await room.webSocketMessage(stale, "ping");
    expect(stale.send).not.toHaveBeenCalled();
  }
  const change = mutation();
  change.item.vaultId = workspaceId;
  for (const frame of [
    "ping",
    writeFrame(change),
    JSON.stringify({ type: "read", id: crypto.randomUUID(), cursor: 0, pageId, selection: 1 }),
  ]) {
    previous.close.mockClear();
    await room.webSocketMessage(previous, frame);
    expect(previous.close).toHaveBeenCalledWith(4004, "WORKSPACE_ACCESS_CHANGED");
    expect(previous.send).not.toHaveBeenCalled();
  }
  expect(push).not.toHaveBeenCalled();
});
it("returns a retryable budget rejection only to the sender", async () => {
  const change = mutation();
  push.mockRejectedValueOnce(new Error("WRITE_BUDGET_EXCEEDED"));
  await room.webSocketMessage(sender, writeFrame(change));
  expect(parseError(sender.send.mock.calls[0][0])).toMatchObject({
    mutationId: change.id,
    status: 429,
    data: { error: "WRITE_BUDGET_EXCEEDED" },
  });
  expect(peer.send).not.toHaveBeenCalled();
});
it("closes only sockets for the erased account on an internal revocation", async () => {
  const target = scopedRoom([sender, peer]);
  const revoke = (id: string) =>
    target.fetch(
      new Request("https://page.internal/erasure", { method: "POST", body: JSON.stringify(id) }),
    );
  expect((await revoke(crypto.randomUUID())).status).toBe(204);
  expect(sender.close).not.toHaveBeenCalled();
  expect((await revoke(userId)).status).toBe(204);
  expect(sender.close).toHaveBeenCalledWith(1008, "SESSION_EXPIRED");
  expect(peer.close).toHaveBeenCalledWith(1008, "SESSION_EXPIRED");
});
const awarenessEnvelope = { v: 1 as const, iv: "A".repeat(16), data: "A".repeat(64) };
const awarenessFrame = (overrides: Record<string, unknown> = {}) =>
  JSON.stringify({
    type: "awareness",
    pageId,
    keyVersion: 1,
    envelope: awarenessEnvelope,
    ...overrides,
  });
function workspaceSocket(sessionId: string, workspaceId: string, subscribedPage: string | null) {
  const ws = socket(sessionId, Date.now() + 3600000, false, { workspaceId });
  ws.serializeAttachment({
    sessionId,
    userId,
    pageId: "scope",
    workspaceId,
    membershipId: userId,
    workspaceSuite: WORKSPACE_GRANT_SUITE,
    sessionExpiresAt: Date.now() + 3600000,
    cursorNotifications: false,
    selective: true,
    subscribedPage,
  });
  return ws;
}
it("broadcasts encrypted awareness only to authorized workspace peers on the same page", async () => {
  const workspaceId = crypto.randomUUID();
  const author = workspaceSocket("approved", workspaceId, pageId);
  const samePage = workspaceSocket("peer", workspaceId, pageId);
  const otherPage = workspaceSocket("other", workspaceId, crypto.randomUUID());
  const unsubscribed = workspaceSocket("none", workspaceId, null);
  const revokedPeer = workspaceSocket("revoked", workspaceId, pageId);
  room = new PageRoom(
    {
      id: { equals: (name: string) => name === `workspace:${workspaceId}` },
      getWebSockets: () => [author, samePage, otherPage, unsubscribed, revokedPeer],
      acceptWebSocket: unavailable,
    },
    env,
  );
  await room.webSocketMessage(author, awarenessFrame({ senderId: crypto.randomUUID() }));
  expect(parseMessage(samePage.send.mock.calls[0][0])).toStrictEqual({
    type: "awareness",
    pageId,
    senderId: userId,
    keyVersion: 1,
    envelope: awarenessEnvelope,
  });
  expect(approvedRoomRecipients).toHaveBeenCalledTimes(1);
  expect(approvedRoomRecipients).toHaveBeenCalledWith(
    expect.objectContaining({ workspaceId }),
    ["approved", "peer", "revoked"],
    undefined,
  );
  expect(author.send).not.toHaveBeenCalled();
  expect(otherPage.send).not.toHaveBeenCalled();
  expect(unsubscribed.send).not.toHaveBeenCalled();
  expect(revokedPeer.send).not.toHaveBeenCalled();
  expect(revokedPeer.close).toHaveBeenCalledWith(4004, "WORKSPACE_ACCESS_CHANGED");
});
it("rejects awareness from personal-room sockets with a 403 error frame", async () => {
  const personalSender = socket("approved", Date.now() + 3600000, false, {});
  const personalPeer = socket("peer", Date.now() + 3600000, false, { subscribedPage: pageId });
  room = new PageRoom(
    {
      id: { equals: (name: string) => name === `personal:${userId}` },
      getWebSockets: () => [personalSender, personalPeer],
      acceptWebSocket: unavailable,
    },
    env,
  );
  await room.webSocketMessage(personalSender, awarenessFrame());
  expect(parseError(personalSender.send.mock.calls[0][0]).status).toBe(403);
  expect(personalPeer.send).not.toHaveBeenCalled();
  expect(approvedRoomRecipients).not.toHaveBeenCalled();
});
it("closes a revoked workspace sender on awareness without delivering to peers", async () => {
  const workspaceId = crypto.randomUUID();
  const revokedSender = workspaceSocket("revoked", workspaceId, pageId);
  const samePage = workspaceSocket("peer", workspaceId, pageId);
  room = new PageRoom(
    {
      id: { equals: (name: string) => name === `workspace:${workspaceId}` },
      getWebSockets: () => [revokedSender, samePage],
      acceptWebSocket: unavailable,
    },
    env,
  );
  await room.webSocketMessage(revokedSender, awarenessFrame());
  expect(revokedSender.close).toHaveBeenCalledWith(4004, "WORKSPACE_ACCESS_CHANGED");
  expect(revokedSender.send).not.toHaveBeenCalled();
  expect(samePage.send).not.toHaveBeenCalled();
  expect(approvedRoomRecipients).toHaveBeenCalledTimes(1);
});
it("isolates awareness broadcast send failures and still delivers to healthy peers", async () => {
  const workspaceId = crypto.randomUUID();
  const author = workspaceSocket("approved", workspaceId, pageId);
  const brokenPeer = workspaceSocket("broken", workspaceId, pageId);
  const healthyPeer = workspaceSocket("healthy", workspaceId, pageId);
  const failure = new Error("broken awareness socket");
  brokenPeer.send.mockImplementationOnce(() => {
    throw failure;
  });
  room = new PageRoom(
    {
      id: { equals: (name: string) => name === `workspace:${workspaceId}` },
      getWebSockets: () => [author, brokenPeer, healthyPeer],
      acceptWebSocket: unavailable,
    },
    env,
  );
  const logged = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    await room.webSocketMessage(author, awarenessFrame());
    expect(brokenPeer.close).toHaveBeenCalledWith(1011, "CONNECTION_FAILED");
    expect(parseMessage(healthyPeer.send.mock.calls[0][0])).toStrictEqual({
      type: "awareness",
      pageId,
      senderId: userId,
      keyVersion: 1,
      envelope: awarenessEnvelope,
    });
    expect(author.send).not.toHaveBeenCalled();
    expect(logged.mock.calls.map(([entry]): unknown => JSON.parse(String(entry)))).toStrictEqual([
      expect.objectContaining({
        level: "error",
        operation: "ws_broadcast",
        error_code: "WS_BROADCAST_FAILED",
      }),
    ]);
    expect(logged.mock.calls.map(([entry]) => String(entry)).join("\n")).not.toContain(
      failure.message,
    );
  } finally {
    logged.mockRestore();
  }
});

it("handles fetch upgrade validation, notify 400/403, unauthorized readStream, 401 socket error, and webSocketClose", async () => {
  // Invalid notify payload -> 400
  const badNotify = await room.fetch(
    new Request("https://page.internal/notify", {
      method: "POST",
      body: JSON.stringify({ invalid: true }),
    }),
  );
  expect(badNotify.status).toBe(400);

  // Invalid workspace notification connection -> 403
  const badWsNotify = await room.fetch(
    new Request("https://page.internal/notify", {
      method: "POST",
      body: JSON.stringify({
        type: "workspace",
        sessionId: "approved",
        userId,
        pageId: "scope",
        sessionExpiresAt: Date.now() - 1000,
      }),
    }),
  );
  expect(badWsNotify.status).toBe(403);

  // GET with invalid/expired connection -> 403
  const expiredFetch = await room.fetch(
    new Request(`https://page.internal/${pageId}`, {
      headers: {
        "X-Veylo-Session": "approved",
        "X-Veylo-User": userId,
        "X-Veylo-Session-Expires": String(Date.now() - 1000),
      },
    }),
  );
  expect(expiredFetch.status).toBe(403);

  // GET with unauthorized personal session -> 403
  const unauthFetch = await room.fetch(
    new Request(`https://page.internal/${pageId}`, {
      headers: {
        "X-Veylo-Session": "revoked",
        "X-Veylo-User": userId,
        "X-Veylo-Session-Expires": String(Date.now() + 60_000),
      },
    }),
  );
  expect(unauthFetch.status).toBe(403);

  // GET without Upgrade: websocket -> 426
  const noUpgrade = await room.fetch(
    new Request(`https://page.internal/${pageId}`, {
      headers: {
        "X-Veylo-Session": "approved",
        "X-Veylo-User": userId,
        "X-Veylo-Session-Expires": String(Date.now() + 60_000),
      },
    }),
  );
  expect(noUpgrade.status).toBe(426);

  // GET with workspace scope and missing membership -> 403
  const workspaceId = crypto.randomUUID();
  const wsRoom = new PageRoom(
    {
      id: { equals: (name: string) => name === `workspace:${workspaceId}` },
      getWebSockets: () => [],
      acceptWebSocket: vi.fn(),
    },
    env,
  );
  const noMember = await wsRoom.fetch(
    new Request("https://page.internal/scope", {
      headers: {
        "X-Veylo-Session": "revoked",
        "X-Veylo-User": userId,
        "X-Veylo-Workspace": workspaceId,
        "X-Veylo-Session-Expires": String(Date.now() + 60_000),
      },
    }),
  );
  expect(noMember.status).toBe(403);

  // GET with workspace scope and valid membership without Upgrade -> 426
  const memberNoUpgrade = await wsRoom.fetch(
    new Request("https://page.internal/scope", {
      headers: {
        "X-Veylo-Session": "approved",
        "X-Veylo-User": userId,
        "X-Veylo-Workspace": workspaceId,
        "X-Veylo-Session-Expires": String(Date.now() + 60_000),
      },
    }),
  );
  expect(memberNoUpgrade.status).toBe(426);

  // readStream with pageId: null when unauthorized -> closeAccess
  const unauthScope = socket("revoked", Date.now() + 60_000, true, {});
  await room.webSocketMessage(
    unauthScope,
    JSON.stringify({ type: "read", id: crypto.randomUUID(), cursor: 0, pageId: null }),
  );
  expect(unauthScope.close).toHaveBeenCalledWith(1008, "SESSION_EXPIRED");

  // ping on page socket when unauthorized -> closeAccess
  const unauthPage = socket("revoked", Date.now() + 60_000);
  await room.webSocketMessage(unauthPage, "ping");
  expect(unauthPage.close).toHaveBeenCalledWith(1008, "SESSION_EXPIRED");

  // readStream throwing 401 -> closes with 1008 SESSION_EXPIRED
  const authScope = socket("approved", Date.now() + 60_000, true, {});
  const { HTTPException } = await import("hono/http-exception");
  readHistory.mockRejectedValueOnce(new HTTPException(401));
  await room.webSocketMessage(
    authScope,
    JSON.stringify({ type: "read", id: crypto.randomUUID(), cursor: 0, pageId }),
  );
  expect(authScope.close).toHaveBeenCalledWith(1008, "SESSION_EXPIRED");

  // webSocketClose forwards code and reason
  const closing = socket("approved");
  room.webSocketClose(closing, 1000, "NORMAL");
  expect(closing.close).toHaveBeenCalledWith(1000, "NORMAL");
});

import { type D1ItemRepository } from "../packages/db/src/index";
import { workerEnv, unavailable } from "../tests/fixtures/cloudflare";
import { requireValue } from "../tests/fixtures/required";
import { pageSocketMessageSchema } from "../packages/shared/src/index";
import { beforeEach, expect, mock, spyOn, test } from "bun:test";
import { encryptedItem, syncEvent } from "../tests/fixtures/encrypted";
import legacy from "../tests/fixtures/legacy-backup.json";
import { type Env } from "../apps/api/src/index";
import { queue } from "../apps/api/src/sync-notifications";
const userId = legacy.bundle.id;
const pageId = crypto.randomUUID();
const session = mock(async (id: string) => id === "approved");
const notesVault = { ...legacy.bundle.vaults[0], userId, deleted: false };
const roomMutationVault = mock(async (id: string) => ({
  approved: Number(id === "approved"),
  vault: notesVault,
}));
const approvedRoomRecipients = mock(
  async (_scope: { userId: string }, ids: string[], source?: string) => [
    ...(source === "approved" ? [{ id: null }] : []),
    ...ids.filter((id) => id !== "revoked").map((id) => ({ id })),
  ],
);
const push = mock(
  async (
    _userId: string,
    mutation: { item: ReturnType<typeof encryptedItem> },
  ): ReturnType<D1ItemRepository["push"]> => ({
    ok: true as const,
    event: syncEvent(mutation.item),
  }),
);
await mock.module("../packages/db/src/index.ts", () => ({
  D1AccountRepository: class {
    approvedRoomSession = session;
    roomMutationVault = roomMutationVault;
    approvedRoomRecipients = approvedRoomRecipients;
  },
  D1ItemRepository: class {
    push = push;
  },
}));
const { PageRoom } = await import("../apps/api/src/page-room");
function parseMessage(message: string) {
  return pageSocketMessageSchema.parse(JSON.parse(message));
}
function parseError(message: string) {
  const parsed = parseMessage(message);
  if (parsed.type !== "error") throw new Error("Expected a sync error");
  return parsed;
}
function socket(
  sessionId = "approved",
  humanExpiresAt = Date.now() + 3600000,
  cursorNotifications = true,
) {
  return {
    send: mock<(message: string) => void>(),
    close: mock(),
    deserializeAttachment: () => ({
      sessionId,
      userId,
      pageId,
      humanExpiresAt,
      cursorNotifications,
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
  sender = socket();
  peer = socket();
  revoked = socket("revoked");
  env = workerEnv({
    PAGES: { get: unavailable, idFromName: (name: string) => name },
    RATE_LIMITER: { limit: mock(async () => ({ success: true })) },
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
const mutation = () => {
  const item = encryptedItem({ id: pageId, vaultId: legacy.bundle.vaults[0].id });
  return { id: item.revisionId, baseVersion: 0, item };
};
test("WebSocket writes persist before ack and broadcast, and exclude revoked recipients", async () => {
  const change = mutation();
  await room.webSocketMessage(sender, JSON.stringify(change));
  expect(push).toHaveBeenCalledWith(userId, change, userId);
  expect(sender.send.mock.calls.map(([data]) => parseMessage(data).type)).toEqual(["ack"]);
  expect(session).not.toHaveBeenCalled();
  expect(roomMutationVault).toHaveBeenCalledTimes(1);
  const message = parseMessage(peer.send.mock.calls[0][0]);
  expect(message).toEqual({ type: "event", event: syncEvent(change.item) });
  expect(revoked.send).not.toHaveBeenCalled();
  expect(revoked.close).toHaveBeenCalledWith(1008, "SESSION_EXPIRED");
});
test("a save with only the sending socket needs no recipient lookup", async () => {
  room = new PageRoom(
    { id: { equals: () => true }, getWebSockets: () => [sender], acceptWebSocket: unavailable },
    env,
  );
  await room.webSocketMessage(sender, JSON.stringify(mutation()));
  expect(parseMessage(requireValue(sender.send.mock.calls[0])[0]).type).toBe("ack");
  expect(approvedRoomRecipients).not.toHaveBeenCalled();
});
const notify = (id: string, sessionId: string) =>
  room.fetch(
    new Request(`https://internal/${id}`, {
      method: "POST",
      body: JSON.stringify({
        pageId: id,
        userId,
        sessionId,
        humanExpiresAt: Date.now() + 3600000,
        cursor: 42,
      }),
    }),
  );
test("HTTP notifications use the same page room and check both sessions before sending a cursor", async () => {
  expect((await notify(pageId, "approved")).status).toBe(204);
  expect(peer.send.mock.calls.map(([data]) => parseMessage(data))).toEqual([
    { type: "sync", pageId, cursor: 42 },
  ]);
  expect(revoked.send).not.toHaveBeenCalled();
  expect(session).not.toHaveBeenCalled();
  expect(approvedRoomRecipients).toHaveBeenCalledTimes(1);
  expect((await notify(crypto.randomUUID(), "approved")).status).toBe(403);
  expect((await notify(pageId, "expired")).status).toBe(403);
  expect(peer.send).toHaveBeenCalledTimes(1);
});
test("HTTP notifications reconnect older clients and skip D1 for an empty room", async () => {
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
function queuedNotification(cursor: number, id = pageId) {
  return {
    id: String(cursor),
    timestamp: new Date(),
    attempts: 1,
    body: {
      pageId: id,
      userId,
      sessionId: "approved",
      humanExpiresAt: Date.now() + 3600000,
      cursor,
    },
    ack: mock(),
    retry: mock(),
  };
}
function deliver(messages: ReturnType<typeof queuedNotification>[]) {
  return queue({ messages }, env);
}
test("a 100-update burst sends only one cursor per batch to each approved peer", async () => {
  const forward = mock<ReturnType<Env["PAGES"]["get"]>["fetch"]>(
    async (request) => new Response(null, { status: (await room.fetch(request)).status }),
  );
  env.PAGES.get = () => ({ fetch: forward });
  for (const [base, count] of [
    [0, 40],
    [40, 40],
    [80, 20],
  ]) {
    const messages = Array.from({ length: count }, (_, index) =>
      queuedNotification(base + count - index),
    );
    await deliver(messages);
    expect(
      messages.every(({ ack, retry }) => ack.mock.calls.length === 1 && !retry.mock.calls.length),
    ).toBe(true);
  }
  expect(forward).toHaveBeenCalledTimes(3);
  expect(approvedRoomRecipients).toHaveBeenCalledTimes(3);
  expect(peer.send.mock.calls.map(([data]) => parseMessage(data))).toEqual(
    [40, 80, 100].map((cursor) => ({ type: "sync", pageId, cursor })),
  );
  expect(revoked.send).not.toHaveBeenCalled();
});
test("only the failed notification group is retried", async () => {
  const forwarded = mock<ReturnType<Env["PAGES"]["get"]>["fetch"]>()
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(new Response(null, { status: 204 }));
  env.PAGES.get = () => ({ fetch: forwarded });
  const messages = [
    queuedNotification(1),
    queuedNotification(2, crypto.randomUUID()),
    queuedNotification(3),
  ];
  await deliver(messages);
  expect(forwarded).toHaveBeenCalledTimes(2);
  expect(messages.map(({ retry }) => retry.mock.calls.length)).toEqual([1, 0, 1]);
  expect(messages.map(({ ack }) => ack.mock.calls.length)).toEqual([0, 1, 0]);
});
test("expired human verification cannot write or receive WebSocket events", async () => {
  const expired = socket("approved", Date.now() - 1);
  await room.webSocketMessage(expired, JSON.stringify(mutation()));
  expect(expired.close).toHaveBeenCalledWith(4003, "TURNSTILE_REQUIRED");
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
  await room.webSocketMessage(sender, JSON.stringify(mutation()));
  expect(expired.close).toHaveBeenCalledWith(4003, "TURNSTILE_REQUIRED");
  expect(expired.send).not.toHaveBeenCalled();
  expect(peer.send).toHaveBeenCalledTimes(1);
});
test("broadcasts to more than 100 distinct sessions with one authorization query", async () => {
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
  await room.webSocketMessage(sender, JSON.stringify(mutation()));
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
test("rejects cross-page writes, expired sessions, malformed frames and oversized messages", async () => {
  const change = mutation();
  await room.webSocketMessage(
    sender,
    JSON.stringify({ ...change, item: { ...change.item, id: crypto.randomUUID() } }),
  );
  expect(parseError(sender.send.mock.calls[0][0]).status).toBe(403);
  expect(push).not.toHaveBeenCalled();
  await room.webSocketMessage(revoked, JSON.stringify(change));
  expect(revoked.close).toHaveBeenCalledWith(1008, "SESSION_EXPIRED");
  await room.webSocketMessage(sender, "{");
  expect(parseError(requireValue(sender.send.mock.calls.at(-1))[0]).status).toBe(400);
  await room.webSocketMessage(sender, "あ".repeat(400000));
  expect(sender.close).toHaveBeenCalledWith(1009, "MESSAGE_TOO_LARGE");
});
test("revalidates idle sessions on ping and rate limits WebSocket frames", async () => {
  await room.webSocketMessage(sender, "ping");
  expect(sender.send).toHaveBeenCalledWith("pong");
  expect(session).toHaveBeenCalledWith("approved", userId, undefined);
  requireValue(env.RATE_LIMITER).limit = mock(async () => ({ success: false }));
  await room.webSocketMessage(sender, JSON.stringify(mutation()));
  expect(sender.close).toHaveBeenCalledWith(1008, "RATE_LIMITED");
  expect(push).not.toHaveBeenCalled();
});
test("rejects unknown vault keys and retains precise CAS conflicts for client merging", async () => {
  const change = mutation();
  await room.webSocketMessage(
    sender,
    JSON.stringify({ ...change, item: { ...change.item, keyVersion: 999 } }),
  );
  expect(parseError(sender.send.mock.calls[0][0]).status).toBe(422);
  expect(push).not.toHaveBeenCalled();
  push.mockResolvedValueOnce({ ok: false, item: change.item, version: 2 });
  await room.webSocketMessage(sender, JSON.stringify(change));
  expect(parseMessage(requireValue(sender.send.mock.calls.at(-1))[0])).toMatchObject({
    type: "error",
    mutationId: change.id,
    status: 409,
    data: { item: change.item, version: 2 },
  });
  expect(peer.send).not.toHaveBeenCalled();
});
test("rejects retired WebSocket write keys, including rotations racing with persistence", async () => {
  const change = mutation();
  const rotated = { ...legacy.bundle.vaults[0], userId, deleted: false, keyVersion: 2 };
  roomMutationVault.mockResolvedValueOnce({ approved: 1, vault: rotated });
  await room.webSocketMessage(sender, JSON.stringify(change));
  expect(parseError(requireValue(sender.send.mock.calls.at(-1))[0]).status).toBe(422);
  expect(push).not.toHaveBeenCalled();
  push.mockRejectedValueOnce(new Error("KEY_REFRESH_REQUIRED"));
  await room.webSocketMessage(sender, JSON.stringify(change));
  expect(parseError(requireValue(sender.send.mock.calls.at(-1))[0]).status).toBe(422);
  expect(peer.send).not.toHaveBeenCalled();
});
test("logs only fixed failure codes for WebSocket writes, broadcasts and connection errors", async () => {
  const change = mutation();
  const failure = new Error(
    `Failed query: insert into items values (?, ?, ?)\nparams: ${userId},${pageId},${JSON.stringify(change.item)}`,
    { cause: new Error("private database diagnostic") },
  );
  const logged = spyOn(console, "error").mockImplementation(() => {});
  try {
    push.mockRejectedValueOnce(failure);
    await room.webSocketMessage(sender, JSON.stringify(change));
    expect(parseMessage(sender.send.mock.calls[0][0])).toMatchObject({
      status: 500,
      data: { error: "SYNC_FAILED" },
    });
    expect(sender.send.mock.calls[0][0]).not.toContain(failure.message);
    peer.send.mockImplementationOnce(() => {
      throw failure;
    });
    await room.webSocketMessage(sender, JSON.stringify(mutation()));
    expect(peer.close).toHaveBeenCalledWith(1011, "CONNECTION_FAILED");
    room.webSocketError(sender, failure);
    expect(sender.close).toHaveBeenCalledWith(1011, "CONNECTION_FAILED");
    expect(logged.mock.calls).toEqual([
      ["WS_SYNC_FAILED"],
      ["WS_BROADCAST_FAILED"],
      ["WS_CONNECTION_FAILED"],
    ]);
  } finally {
    logged.mockRestore();
  }
});

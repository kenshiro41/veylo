import * as v from "valibot";
import { expect, test } from "bun:test";
import {
  pageMetadataSchema,
  pageSocketMessageSchema,
  streamPageSchema,
  type EncryptedItem,
} from "../packages/shared/src/index";
import { encryptedItem } from "../tests/fixtures/encrypted";
import legacy from "../tests/fixtures/legacy-backup.json";
import {
  connect,
  nextClose,
  db,
  peerDevice,
  receive,
  registerFixtureHooks,
  request,
  runtime,
} from "./worker-runtime.fixture";
import { requireValue } from "../tests/fixtures/required";
import { tokenHash } from "../packages/auth/src/index";

registerFixtureHooks(new URL("./worker-runtime-ping.worker.ts", import.meta.url));
type Socket = Awaited<ReturnType<typeof connect>>;
const path = "/sync/socket?notify=selective";
const vaultId = legacy.bundle.vaults[0].id;
const metadata = v.parse(pageMetadataSchema, legacy.bundle.vaults[0].master);
function page(id: string = crypto.randomUUID(), navigation = metadata): EncryptedItem {
  return { ...encryptedItem({ id, vaultId }), navigation };
}

async function read(socket: Socket, cursor: number, pageId?: string, selection?: number) {
  const id = crypto.randomUUID();
  const received = receive(socket, "history").then((message) =>
    v.parse(pageSocketMessageSchema, JSON.parse(message)),
  );
  socket.send(JSON.stringify({ type: "read", id, cursor, pageId, selection }));
  const reply = await received;
  if (reply.type !== "history" || reply.id !== id) throw new Error("Unexpected history reply");
  return reply.history;
}
async function push(socket: Socket, item: EncryptedItem, baseVersion: number) {
  const received = receive(socket, "saved").then((message) =>
    v.parse(pageSocketMessageSchema, JSON.parse(message)),
  );
  socket.send(JSON.stringify({ id: item.revisionId, item, baseVersion }));
  const ack = await received;
  if (ack.type !== "saved") throw new Error("Expected ACK");
  expect(ack.mutationId).toBe(item.revisionId);
  expect(ack.version).toBe(baseVersion + 1);
  return ack;
}
function update(socket: Socket) {
  return receive(socket, "update").then((message) => {
    const parsed = v.parse(pageSocketMessageSchema, JSON.parse(message));
    if (parsed.type !== "update") throw new Error("Expected update");
    return parsed;
  });
}

test("scope sockets separate navigation and body and recover a switch across hibernation", async () => {
  const owner = await connect("owner-token", path);
  const peer = await connect("peer-token", path);
  const first = page();
  const second = page();
  try {
    await push(owner, first, 0);
    await push(owner, second, 0);
    const initial = await read(peer, 0);
    const listed = initial.events.flatMap((event) => ("page" in event ? [event.page.id] : []));
    expect(listed).toContain(first.id);
    expect(listed).toContain(second.id);
    expect((await read(peer, 0, second.id, 1)).cursor).toBe(1);
    await requireValue(runtime).unsafeEvictDurableObject("veylo-runtime-test", "PageRoom", {
      name: `personal:${legacy.bundle.id}`,
      webSockets: "hibernate",
    });
    const received = update(peer);
    await push(owner, page(first.id), 1);
    const body = page(second.id);
    await push(owner, body, 1);
    expect((await received).event).toMatchObject({ item: body, version: 2 });
    const title = page(first.id, { ...metadata, iv: "AAAAAAAAAAAAAAAA" });
    const renamed = update(peer);
    const ack = await push(owner, title, 2);
    expect(await renamed).toEqual({
      type: "update",
      previous: initial.cursor,
      event: {
        cursor: ack.cursor,
        version: 3,
        page: {
          id: first.id,
          vaultId,
          deleted: false,
          keyVersion: 1,
          navigation: requireValue(title.navigation),
        },
      },
    });
    const concurrent = read(peer, 1, first.id, 2);
    const next = page(first.id, requireValue(title.navigation));
    await push(owner, next, 3);
    const history = await concurrent;
    expect(history.events.map(({ version }) => version)).toEqual(
      history.cursor === 4 ? [2, 3, 4] : [2, 3],
    );
    expect((await read(peer, history.cursor, first.id)).cursor).toBe(4);
    expect((await read(peer, ack.cursor)).events).toEqual([]);
  } finally {
    owner.close(1000);
    peer.close(1000);
  }
});

test("a reconnect reads only the requested page's missed versions in bounded batches", async () => {
  const first = page();
  const other = page();
  const entries = Array.from({ length: 202 }, (_, index) => ({
    item: page(index % 2 ? other.id : first.id),
    version: Math.floor(index / 2) + 1,
  }));
  await db.batch(
    entries.map(({ item, version }) =>
      db
        .prepare(
          `insert into sync_events (item_id, user_id, vault_id, mutation_id, version, ciphertext, navigation_changed)
           values (?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          item.id,
          legacy.bundle.id,
          vaultId,
          item.revisionId,
          version,
          JSON.stringify(item),
          Number(version === 1),
        ),
    ),
  );
  let peer = await connect("peer-token", path);
  try {
    const firstPage = await read(peer, 0, first.id, 1);
    expect(firstPage).toMatchObject({ cursor: 100, more: true });
    expect(firstPage.events).toHaveLength(100);
    expect(firstPage.events.every((event) => "item" in event && event.item.id === first.id)).toBe(
      true,
    );
    expect(await read(peer, 100, first.id)).toMatchObject({ cursor: 101, more: false });
    peer.close(1000);
    peer = await connect("peer-token", path);
    expect(await read(peer, 100, first.id, 1)).toMatchObject({
      cursor: 101,
      more: false,
      events: [expect.objectContaining({ version: 101 })],
    });
  } finally {
    peer.close(1000);
  }
});

test("a session expiring during a ping closes before any status can be sent", async () => {
  const token = "expire-during-ping";
  const id = await tokenHash(token);
  const now = Date.now();
  await db
    .prepare(
      "INSERT INTO sessions (id, user_id, device_id, expires_at, reauth_at, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    )
    .bind(id, legacy.bundle.id, peerDevice, now + 600000, now, now)
    .run();
  const peer = await connect(token, path);
  try {
    const frame = new Promise((resolve) =>
      peer.addEventListener("message", () => resolve("unexpected data frame"), { once: true }),
    );
    const outcome = Promise.race([nextClose(peer), frame]);
    peer.send("ping");
    expect(await outcome).toEqual({ code: 1008, reason: "SESSION_EXPIRED" });
    const expiry = await db
      .prepare("SELECT expires_at FROM sessions WHERE id = ?")
      .bind(id)
      .first("expires_at");
    expect(expiry).toBe(0);
  } finally {
    peer.close(1000);
  }
});

test("revoked devices cannot read the selective history over HTTP or a hibernated socket", async () => {
  const peer = await connect("peer-token", path);
  try {
    await db.prepare("update devices set status='revoked' where id=?").bind(peerDevice).run();
    const headers = { Cookie: "__Host-veylo_session=peer-token" };
    expect((await request("/sync?stream=navigation", { headers })).status).toBe(401);
    const denied = nextClose(peer);
    peer.send(JSON.stringify({ type: "read", id: crypto.randomUUID(), cursor: 0 }));
    expect(await denied).toEqual({ code: 1008, reason: "SESSION_EXPIRED" });
    const response = await request("/sync?stream=navigation");
    expect(v.safeParse(streamPageSchema, await response.json()).success).toBe(true);
  } finally {
    peer.close(1000);
    await db.prepare("update devices set status='approved' where id=?").bind(peerDevice).run();
  }
});

test("persists a workspace rename and pushes encrypted metadata to the open scope", async () => {
  const peer = await connect("peer-token", path);
  try {
    const renamed = { ...metadata, iv: "BBBBBBBBBBBBBBBB" };
    const delivered = receive(peer, "status");
    const response = await request(`/workspaces/${vaultId}`, {
      method: "PUT",
      body: JSON.stringify({ metadata: renamed, keyVersion: 1 }),
    });
    expect(response.status).toBe(200);
    expect(JSON.parse(await delivered)).toMatchObject({
      type: "status",
      selective: true,
      workspaceList: [expect.objectContaining({ id: vaultId, metadata: renamed })],
    });
  } finally {
    peer.close(1000);
  }
});

test("isolates Account A -> B -> A selective WS/HTTP streams and deduplicates interrupted WS push", async () => {
  const userB = crypto.randomUUID();
  const vaultB = crypto.randomUUID();
  const deviceB = crypto.randomUUID();
  const bundleB = {
    ...legacy.bundle,
    id: userB,
    vaults: [{ ...legacy.bundle.vaults[0], id: vaultB }],
  };
  await db.batch([
    db
      .prepare("INSERT INTO users (id, bundle, created_at) VALUES (?, ?, ?)")
      .bind(userB, JSON.stringify(bundleB), Date.now()),
    db
      .prepare(
        "INSERT INTO vaults (id, user_id, kind, key_version, updated_at) VALUES (?, ?, 'notes', 1, ?)",
      )
      .bind(vaultB, userB, Date.now()),
    db
      .prepare(
        "INSERT INTO devices (id, user_id, token_hash, name, status, created_at, last_seen_at) VALUES (?, ?, ?, 'user-b', 'approved', ?, ?)",
      )
      .bind(deviceB, userB, deviceB, Date.now(), Date.now()),
    db
      .prepare(
        "INSERT INTO sessions (id, user_id, device_id, expires_at, reauth_at, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .bind(await tokenHash("user-b-token"), userB, deviceB, Date.now() + 600000, Date.now(), Date.now()),
  ]);

  const sockA = await connect("owner-token", path);
  const sockB = await connect("user-b-token", path);
  try {
    const itemA = page();
    const itemB = { ...encryptedItem({ vaultId: vaultB }), navigation: metadata };
    await push(sockA, itemA, 0);
    await push(sockB, itemB, 0);

    const navB = await read(sockB, 0);
    expect(navB.events.some((e) => "page" in e && e.page.id === itemA.id)).toBe(false);
    expect(navB.events.some((e) => "page" in e && e.page.id === itemB.id)).toBe(true);

    // Interrupted WS save retried over HTTP with the same mutationId records exactly once
    const retryItem = page();
    const mutation = { id: retryItem.revisionId, baseVersion: 0, item: retryItem };
    sockA.send(JSON.stringify(mutation));
    sockA.close(1000);
    const httpRetry = await request("/sync", { method: "POST", body: JSON.stringify(mutation) });
    expect(httpRetry.status).toBe(200);
    expect(
      await db
        .prepare("SELECT count(*) AS count FROM sync_events WHERE mutation_id = ?")
        .bind(retryItem.revisionId)
        .first("count"),
    ).toBe(1);
    const navA = v.parse(
      streamPageSchema,
      await (await request("/sync?stream=navigation&cursor=0")).json(),
    );
    expect(navA.events.some((e) => "page" in e && e.page.id === retryItem.id)).toBe(true);
    expect(navA.events.some((e) => "page" in e && e.page.id === itemB.id)).toBe(false);
  } finally {
    if (sockA.readyState < 2) sockA.close(1000);
    if (sockB.readyState < 2) sockB.close(1000);
  }
});

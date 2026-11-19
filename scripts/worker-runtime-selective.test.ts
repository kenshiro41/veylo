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
  db,
  peerDevice,
  receive,
  registerFixtureHooks,
  request,
  runtime,
} from "./worker-runtime.fixture";
import { requireValue } from "../tests/fixtures/required";

registerFixtureHooks();
type Socket = Awaited<ReturnType<typeof connect>>;
const path = "/sync/socket?notify=selective";
const vaultId = legacy.bundle.vaults[0].id;
const metadata = pageMetadataSchema.parse(legacy.bundle.vaults[0].master);
function page(id: string = crypto.randomUUID(), navigation = metadata): EncryptedItem {
  return { ...encryptedItem({ id, vaultId }), navigation };
}

async function read(socket: Socket, cursor: number, pageId?: string, selection?: number) {
  const id = crypto.randomUUID();
  const received = receive(socket, "history").then((message) =>
    pageSocketMessageSchema.parse(JSON.parse(message)),
  );
  socket.send(JSON.stringify({ type: "read", id, cursor, pageId, selection }));
  const reply = await received;
  if (reply.type !== "history" || reply.id !== id) throw new Error("Unexpected history reply");
  return reply.history;
}
async function push(socket: Socket, item: EncryptedItem, baseVersion: number) {
  const received = receive(socket, "saved").then((message) =>
    pageSocketMessageSchema.parse(JSON.parse(message)),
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
    const parsed = pageSocketMessageSchema.parse(JSON.parse(message));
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
          `insert into items values (?, ?, ?, ?, 1, 1, ?, 0, 0, ?)
     on conflict(id) do update set revision_id=excluded.revision_id,
       version=excluded.version,ciphertext=excluded.ciphertext`,
        )
        .bind(item.id, legacy.bundle.id, vaultId, item.revisionId, version, JSON.stringify(item)),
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

test("revoked devices cannot read the selective history over HTTP or a hibernated socket", async () => {
  const peer = await connect("peer-token", path);
  try {
    await db.prepare("update devices set status='revoked' where id=?").bind(peerDevice).run();
    const headers = { Cookie: "__Host-veylo_session=peer-token" };
    expect((await request("/sync?stream=navigation", { headers })).status).toBe(401);
    const denied = receive(peer, "error");
    peer.send(JSON.stringify({ type: "read", id: crypto.randomUUID(), cursor: 0 }));
    expect(JSON.parse(await denied)).toMatchObject({ status: 401 });
    const response = await request("/sync?stream=navigation");
    expect(streamPageSchema.safeParse(await response.json()).success).toBe(true);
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
      body: JSON.stringify({ metadata: renamed }),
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

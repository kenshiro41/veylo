import { deflateSync } from "fflate";
import * as v from "valibot";
import { expect, it, vi } from "vite-plus/test";
import { readBackup, restoreMissing } from "@/application/backup/backup.client";
import {
  editPage,
  loadPage,
  prepareBody,
  readPage,
  snapshotPage,
} from "@/application/pages/page-crdt.client";
import {
  closeAccountStore,
  listTrash,
  remove,
  restoreTrash,
  lockVault,
  openAccountStore,
  openVault,
  save,
  syncNow,
  useVault,
} from "@/application/vault.client";
import { createItem } from "../packages/core/src/index";
import {
  MAX_ITEM_PLAINTEXT_BYTES,
  createBackup,
  decryptItem,
  encryptItem,
  open,
  rotateVaultWithNewAccessKey,
  seal,
  unlock,
  verifyBackup,
} from "../packages/crypto/src/index";
import {
  type EncryptedItem,
  type KeyBundle,
  type SyncEvent,
  mutationSchema,
  recordSchema,
} from "../packages/shared/src/index";
import { deleteAllAccountStores, registerAccount } from "../packages/storage/src/index";
import { syncEvent, syncPullResponse } from "./fixtures/encrypted";
import { jsonBody } from "./fixtures/http";
import { requireValue } from "./fixtures/required";
import { testSession } from "./fixtures/session";
import { currentDb, initial, mockApi, registerFixtureHooks } from "./vault.fixture";

registerFixtureHooks();

function vaultKey(vaultId = initial.bundle.vaults[0].id) {
  return requireValue(initial.keys.get(vaultId));
}

function paragraph(id: string, text: string) {
  return {
    id,
    type: "paragraph",
    props: { textColor: "default", backgroundColor: "default", textAlignment: "left" },
    content: [{ type: "text", text, styles: {} }],
    children: [],
  };
}

function blockText(item: ReturnType<typeof createItem>) {
  const first = v.parse(recordSchema, item.blocks[0]);
  const content = Array.isArray(first.content) ? first.content : [];
  const span = v.parse(recordSchema, content[0]);
  return typeof span.text === "string" ? span.text : "";
}

function installCasMock(
  events: SyncEvent[],
  options: { shouldDrop?: () => boolean; bundle?: KeyBundle; bundleVersion?: number } = {},
) {
  let postAttempts = 0;
  const handlePost = (init?: RequestInit) => {
    postAttempts++;
    const mutation = v.parse(mutationSchema, jsonBody(init));
    const existing = events.find((e) => e.mutationId === mutation.id);
    const head = events.at(-1);
    const headVersion = head ? head.version : 0;
    if (!existing && headVersion !== mutation.baseVersion) {
      return Response.json(
        { item: requireValue(head).item, version: headVersion },
        { status: 409 },
      );
    }
    const event = existing ?? syncEvent(mutation.item, mutation.baseVersion + 1, events.length + 1);
    if (!existing) events.push(event);
    if (options.shouldDrop?.()) throw new TypeError("Simulated network drop after commit");
    return Response.json(event);
  };
  vi.stubGlobal(
    "fetch",
    vi.fn((path: string, init?: RequestInit) => {
      if (path === "/api/keys") {
        return Promise.resolve(
          Response.json({
            bundle: options.bundle ?? initial.bundle,
            version: options.bundleVersion ?? 1,
          }),
        );
      }
      if (path === "/api/workspaces") return Promise.resolve(Response.json([]));
      if (path === "/api/sync" && init?.method === "POST") return Promise.resolve(handlePost(init));
      return Promise.resolve(syncPullResponse(path, events));
    }),
  );
  return () => postAttempts;
}

async function sealRawItemPayload(
  key: CryptoKey,
  base: EncryptedItem,
  rawBytes: Uint8Array,
  revisionId = crypto.randomUUID(),
) {
  const aad = (purpose: string, rev: string) =>
    JSON.stringify([
      "veylo",
      1,
      purpose,
      base.vaultId,
      base.id,
      rev,
      base.keyVersion,
      base.updatedAt,
      base.deleted,
    ]);
  const rawKey = await open(key, base.wrappedKey, aad("item-key", base.revisionId));
  try {
    const itemCrypto = await crypto.subtle.importKey("raw", rawKey, "AES-GCM", false, ["encrypt"]);
    return {
      ...base,
      revisionId,
      wrappedKey: await seal(key, rawKey, aad("item-key", revisionId)),
      content: await seal(itemCrypto, rawBytes, aad("content", revisionId)),
    };
  } finally {
    rawKey.fill(0);
  }
}

it("recovers from lost ACK via idempotent retry and preserves concurrent edits", async () => {
  const item = { ...createItem(), blocks: [paragraph("p1", "initial")] };
  await save(item);
  const queued = requireValue((await currentDb().queue.toArray())[0]);
  const events: SyncEvent[] = [];
  const dropState = { dropAck: true };
  const attempts = installCasMock(events, {
    shouldDrop: createSingleDropPredicate(dropState),
  });

  useVault.setState({ session: testSession() });
  await expect(syncNow()).rejects.toThrow("Simulated network drop");
  expect(await currentDb().queue.get(queued.id)).toBeDefined();

  // Retry the exact same mutationId after lost ACK (idempotent replay on server).
  await syncNow();
  expect(attempts()).toBe(2);
  expect(events).toHaveLength(1);
  expect(await currentDb().queue.count()).toBe(0);

  // Concurrent local edit entering queue during a lost ACK resolves cleanly via 409 merge.
  dropState.dropAck = true;
  await save({ ...item, title: "first edit" });
  await expect(syncNow()).rejects.toThrow("Simulated network drop");
  await save({ ...item, title: "concurrent edit after lost ack" });
  await syncNow();
  expect(await currentDb().queue.count()).toBe(0);
  expect(await currentDb().conflicts.count()).toBe(0);
  expect(useVault.getState().items[0].title).toBe("concurrent edit after lost ack");
});

it("handles out-of-order and duplicate events idempotently without timestamp reliance", async () => {
  const vault = initial.bundle.vaults[0];
  const key = vaultKey(vault.id);
  const baseItem = { ...createItem(), title: "v1", blocks: [paragraph("p1", "base")] };
  const doc = loadPage(baseItem, baseItem.id);
  prepareBody(doc);
  const e1 = await encryptItem(key, vault.id, 1, baseItem.id, snapshotPage(doc));
  editPage(doc, { ...baseItem, title: "v2" });
  const e2 = await encryptItem(key, vault.id, 1, baseItem.id, snapshotPage(doc));
  doc.doc.destroy();

  const ev1 = syncEvent(e1, 1, 1);
  const ev2 = syncEvent(e2, 2, 2);
  const phaseState = { phase: 0 };
  mockApi(createPhasedOrderHandler(phaseState, ev1, ev2));

  useVault.setState({ session: testSession() });
  await expect(syncNow()).rejects.toThrow("一致しません");
  phaseState.phase = 1;
  await expect(syncNow()).rejects.toThrow("順序が不正");
  phaseState.phase = 2;
  await syncNow();
  expect(useVault.getState().items[0].title).toBe("v2");
  // Duplicate delivery on already-applied revision is idempotent.
  await currentDb().apply(ev2);
  await syncNow();
  expect((await currentDb().items.get(baseItem.id))?.version).toBe(2);
  expect(useVault.getState().items[0].title).toBe("v2");
});

it("keeps a concurrent edit deleted until explicit restore and resends the restore after ACK loss", async () => {
  const item = { ...createItem(), blocks: [paragraph("p1", "original")] };
  await save(item);
  const db = currentDb();
  const base = requireValue(await db.items.get(item.id)).item;
  const key = vaultKey(base.vaultId);
  const peer = loadPage(await decryptItem(key, base), base.revisionId);
  editPage(peer, { ...item, blocks: [paragraph("p1", "offline edit")] });
  const remote = await encryptItem(key, base.vaultId, 1, item.id, snapshotPage(peer));
  peer.doc.destroy();
  await remove(item);
  const events = [syncEvent(remote, 1, 1)];
  let drop = false;
  installCasMock(events, { shouldDrop: () => drop });
  useVault.setState({ session: testSession() });
  await syncNow();
  expect(requireValue(events.at(-1)).item.deleted).toBe(true);
  expect(useVault.getState().items).toStrictEqual([]);
  await restoreTrash(requireValue((await listTrash())[0]));
  drop = true;
  await expect(syncNow()).rejects.toThrow("Simulated network drop");
  const restored = requireValue(events.at(-1)).item;
  expect(restored.deleted).toBe(false);
  expect(await db.queue.get(restored.revisionId)).toBeDefined();
  drop = false;
  await syncNow();
  expect(await db.queue.count()).toBe(0);
  expect(events.filter((event) => event.item.revisionId === restored.revisionId)).toHaveLength(1);
  expect(blockText(useVault.getState().items[0])).toBe("offline edit");
});

it("auto-merges 409 conflicts between two devices regardless of updatedAt order", async () => {
  const vault = initial.bundle.vaults[0];
  const key = vaultKey(vault.id);
  const item = { ...createItem(), blocks: [paragraph("p1", "hello")] };
  await save(item);
  const baseRow = requireValue(await currentDb().items.get(item.id));
  const remotePage = loadPage(await decryptItem(key, baseRow.item), baseRow.item.revisionId);
  prepareBody(remotePage);
  editPage(remotePage, {
    ...readPage(remotePage),
    tags: ["remote-tag"],
    blocks: [paragraph("p1", "hello remote")],
  });
  const remoteItem = await encryptItem(key, vault.id, 1, item.id, snapshotPage(remotePage));
  remotePage.doc.destroy();
  const events = [syncEvent(remoteItem, 1, 1)];
  const now = vi.spyOn(Date, "now").mockReturnValue(remoteItem.updatedAt + 1);
  try {
    await save({ ...item, favorite: true });
  } finally {
    now.mockRestore();
  }
  const localRow = requireValue(await currentDb().items.get(item.id));
  expect(localRow.item.updatedAt).toBeGreaterThan(remoteItem.updatedAt);

  installCasMock(events);
  useVault.setState({ session: testSession() });
  await syncNow();
  expect(await currentDb().conflicts.count()).toBe(0);
  expect(await currentDb().queue.count()).toBe(0);
  const head = requireValue(events.at(-1));
  const merged = await decryptItem(key, head.item);
  expect(merged).toMatchObject({ favorite: true, tags: ["remote-tag"], crdt: { v: 2 } });
  const verifiedDoc = loadPage(merged, head.item.revisionId);
  expect(blockText(readPage(verifiedDoc))).toBe("hello remote");
  verifiedDoc.doc.destroy();
});

it("recovers cleanly after 50 offline remote revisions and concurrent local edits", async () => {
  const vault = initial.bundle.vaults[0];
  const key = vaultKey(vault.id);
  const item = { ...createItem(), blocks: [paragraph("p1", "start")] };
  await save(item);
  const baseRow = requireValue(await currentDb().items.get(item.id));
  const peerDoc = loadPage(await decryptItem(key, baseRow.item), baseRow.item.revisionId);
  prepareBody(peerDoc);
  const events: SyncEvent[] = [syncEvent(baseRow.item, 1, 1)];

  for (let rev = 2; rev <= 51; rev++) {
    const cur = readPage(peerDoc);
    editPage(peerDoc, buildRevisionUpdate(cur, rev));
    const enc = await encryptItem(key, vault.id, 1, item.id, snapshotPage(peerDoc));
    events.push(syncEvent(enc, rev, rev));
  }
  peerDoc.doc.destroy();

  await currentDb().items.put({ ...baseRow, version: 1 });
  await currentDb().queue.clear();
  await save({ ...item, title: "offline local title" });

  installCasMock(events);
  useVault.setState({ session: testSession() });
  await syncNow();
  const serverHead = requireValue(events.at(-1));
  expect(serverHead.version).toBe(52);
  expect(await currentDb().queue.count()).toBe(0);
  expect(useVault.getState().items[0]).toMatchObject({
    title: "offline local title",
    tags: ["peer-tag"],
  });
  const finalPlain = await decryptItem(key, serverHead.item);
  const check = loadPage(finalPlain, serverHead.item.revisionId);
  expect(blockText(readPage(check))).toBe("start r51");
  check.doc.destroy();
});

it("quarantines corrupt compressed payloads, unknown versions, and decompression bombs then repairs", async () => {
  const vault = initial.bundle.vaults[0];
  const key = vaultKey(vault.id);
  const item = { ...createItem(), title: "safe local" };
  await save(item);
  await currentDb().queue.clear();
  const baseRow = requireValue(await currentDb().items.get(item.id));
  const bomb = deflateSync(new Uint8Array(MAX_ITEM_PLAINTEXT_BYTES + 2048));
  const badPayloads = [
    new Uint8Array([0x00, 0x01, 0xff, 0xff]),
    new Uint8Array([0x00, 0x02, 0x00]),
    new Uint8Array([0x00, 0x01, ...bomb]),
  ];

  let cursor = 1;
  for (const badBytes of badPayloads) {
    const badItem = await sealRawItemPayload(key, baseRow.item, badBytes);
    const ev = syncEvent(badItem, cursor + 1, cursor);
    cursor++;
    mockApi(createSingleEventHandler(ev));
    useVault.setState({ session: testSession() });
    await syncNow();
    expect((await currentDb().items.get(item.id))?.item).toStrictEqual(baseRow.item);
    expect(useVault.getState().error).toContain("隔離");
  }

  const repairedDoc = loadPage(item, baseRow.item.revisionId);
  prepareBody(repairedDoc);
  editPage(repairedDoc, { ...item, title: "repaired title" });
  const repaired = await encryptItem(key, vault.id, 1, item.id, snapshotPage(repairedDoc));
  repairedDoc.doc.destroy();
  const repairedEv = syncEvent(repaired, cursor + 1, cursor);
  mockApi(createSingleEventHandler(repairedEv));
  await syncNow();
  expect(useVault.getState().items[0].title).toBe("repaired title");
});

it("upgrades queued v2 items during key rotation and restores mixed v2/legacy backups", async () => {
  const vault = initial.bundle.vaults[0];
  const k1 = vaultKey(vault.id);
  const itemV2 = { ...createItem(), title: "v2 page" };
  const itemLegacy = { ...createItem(), title: "legacy page" };

  await save(itemV2);
  const rotated = await rotateVaultWithNewAccessKey(initial.bundle, vault.id, initial.recoveryKey);
  rotated.vakBytes.fill(0);
  const rotatedBundle = rotated.bundle;
  const rotatedKeys = await unlock(rotatedBundle, initial.recoveryKey);
  const k2 = requireValue(rotatedKeys.get(`${vault.id}:2`));

  await currentDb().meta.bulkPut([
    { key: "bundle", value: rotatedBundle },
    { key: "keyVersion", value: 2 },
  ]);
  await lockVault();
  await openVault(initial.recoveryKey);
  const events: SyncEvent[] = [];
  installCasMock(events, { bundle: rotatedBundle, bundleVersion: 2 });
  useVault.setState({ session: testSession() });
  await syncNow();
  expect(events).toHaveLength(1);
  expect(events[0].item.keyVersion).toBe(2);
  expect(await decryptItem(k2, events[0].item)).toMatchObject({ title: "v2 page", crdt: { v: 2 } });

  const encLegacy = await encryptItem(k1, vault.id, 1, itemLegacy.id, itemLegacy, true);
  const rotatedItem = { ...createItem(), title: "v2 rotated" };
  const rotDoc = loadPage(rotatedItem, rotatedItem.id);
  prepareBody(rotDoc);
  const encRotated = await encryptItem(k2, vault.id, 2, rotatedItem.id, snapshotPage(rotDoc));
  rotDoc.doc.destroy();

  const backupObj = await createBackup(
    rotatedBundle,
    rotatedKeys,
    [events[0].item, encLegacy, encRotated],
    [],
  );
  const backupJson = JSON.stringify(backupObj);
  const verified = await verifyBackup(JSON.parse(backupJson), initial.recoveryKey);
  expect(verified.backup.items).toHaveLength(3);
  verified.keys.clear();

  await lockVault();
  closeAccountStore();
  await deleteAllAccountStores();
  const { backup, keys } = await readBackup(backupJson, initial.recoveryKey);
  const store = await openAccountStore(backup.bundle.id);
  registerAccount(backup.bundle.id, "local", true);
  await restoreMissing(store, backup, keys);
  keys.clear();
  await openVault(initial.recoveryKey);
  const deleted = requireValue((await listTrash())[0]);
  expect(deleted.id).toBe(itemLegacy.id);
  expect(deleted.deletedAt).toBeUndefined();
  await restoreTrash(deleted);
  const restored = requireValue(await store.items.get(itemLegacy.id)).item;
  expect(restored.keyVersion).toBe(2);
  expect(await decryptItem(k2, restored)).toMatchObject({ title: itemLegacy.title });
  const titles = useVault.getState().items.map((page) => page.title);
  expect(titles).toStrictEqual(expect.arrayContaining(["v2 page", "legacy page", "v2 rotated"]));
  rotatedKeys.clear();
});

function createSingleDropPredicate(state: { dropAck: boolean }) {
  return () => {
    if (!state.dropAck) return false;
    state.dropAck = false;
    return true;
  };
}

function createPhasedOrderHandler(state: { phase: number }, ev1: SyncEvent, ev2: SyncEvent) {
  return (path: string) => {
    if (path === "/api/keys") return { bundle: initial.bundle, version: 1 };
    if (state.phase === 0) return { events: [ev2, ev1], cursor: 2, more: false };
    if (state.phase === 1) return { events: [ev1, ev1], cursor: 1, more: false };
    const cursor = Number(new URL(path, "http://localhost").searchParams.get("cursor"));
    const page = [ev1, ev2].filter((event) => event.cursor > cursor);
    return { events: page, cursor: page.at(-1)?.cursor ?? cursor, more: false };
  };
}

function buildRevisionUpdate(cur: ReturnType<typeof readPage>, rev: number) {
  return {
    ...cur,
    ...(rev === 51 ? { tags: ["peer-tag"] } : {}),
    blocks: [paragraph("p1", `start r${rev}`)],
  };
}

function createSingleEventHandler(ev: SyncEvent) {
  return (path: string) =>
    path === "/api/keys"
      ? { bundle: initial.bundle, version: 1 }
      : { events: [ev], cursor: ev.cursor, more: false };
}

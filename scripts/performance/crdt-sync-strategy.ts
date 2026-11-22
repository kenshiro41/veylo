import type { D1PreparedStatement } from "@cloudflare/workers-types";
import * as Y from "../../apps/web/node_modules/yjs";
import {
  compressBytes,
  decode,
  decompressBytes,
  decryptItem,
  encode,
  encryptItem,
  encryptPageMetadata,
  itemKey,
  seal,
  unlock,
} from "../../packages/crypto/src/index";
import { createItem, pageMetadata } from "../../packages/core/src/index";
import {
  encryptedItemSchema,
  pageSocketMessageSchema,
  recordSchema,
  requireValue,
  streamPageSchema,
  type EncryptedItem,
  type SyncEvent,
} from "../../packages/shared/src/index";
import { buildWorker, createRuntime, origin, password, seed, type Metric } from "./runtime";

type Strategy = "baseline" | "optionA" | "optionC" | "optionB_proto";
type Runtime = Awaited<ReturnType<typeof createRuntime>>;
type Socket = NonNullable<Awaited<ReturnType<Runtime["dispatchFetch"]>>["webSocket"]>;
type Frame = ReturnType<typeof pageSocketMessageSchema.parse>;

const strategies: Strategy[] = ["baseline", "optionA", "optionC", "optionB_proto"];
const encoder = new TextEncoder();
const CHECKPOINT_INTERVAL = 20;

const words = [
  "同期",
  "暗号化",
  "保管庫",
  "ページ",
  "編集",
  "履歴",
  "端末",
  "オフライン",
  "復帰",
  "検証",
  "設計",
  "性能",
  "測定",
  "圧縮",
  "差分",
  "チェックポイント",
  "整合性",
  "鍵世代",
  "権限",
  "保存",
  "architecture",
  "snapshot",
  "delta",
  "checkpoint",
  "encryption",
  "latency",
  "throughput",
  "storage",
  "の",
  "を",
  "に",
  "は",
  "が",
  "で",
  "と",
  "から",
  "まで",
  "を確認する。",
  "を改善する。",
];

function createProse(seedInit = 42) {
  let state = seedInit;
  return (count: number) =>
    Array.from({ length: count }, () => {
      state = (state * 1664525 + 1013904223) >>> 0;
      return words[state % words.length];
    }).join("");
}

function makeInitialDoc(pageId: string, paragraphs = 40) {
  const nextWords = createProse(42);
  const doc = new Y.Doc();
  const frag = doc.getXmlFragment("body");
  const blocks: Record<string, unknown>[] = [];
  for (let i = 0; i < paragraphs; i++) {
    const txt = `${i + 1}. ${nextWords(24)}`;
    const container = new Y.XmlElement("blockContainer");
    container.setAttribute("id", `blk-${i}`);
    const paragraph = new Y.XmlElement("paragraph");
    const yText = new Y.XmlText();
    yText.insert(0, txt);
    paragraph.insert(0, [yText]);
    container.insert(0, [paragraph]);
    frag.insert(i, [container]);
    blocks.push({
      id: `blk-${i}`,
      type: "paragraph",
      props: { textColor: "default", backgroundColor: "default", textAlignment: "left" },
      content: [{ type: "text", text: txt, styles: {} }],
      children: [],
    });
  }
  const map = doc.getMap("page");
  map.set("id", pageId);
  map.set("kind", "notes");
  map.set("title", "CRDT Sync Strategy Benchmark");
  map.set("icon", "📄");
  map.set("tags", ["sync", "benchmark"]);
  map.set("parentId", null);
  map.set("favorite", false);
  map.set("order", 0);
  map.set("richText", true);
  map.set("blocks", blocks);
  return { doc, blocks, nextWords };
}

function extractBlocks(doc: Y.Doc) {
  const frag = doc.getXmlFragment("body");
  const blocks: Record<string, unknown>[] = [];
  for (let i = 0; i < frag.length; i++) {
    const container = frag.get(i) as Y.XmlElement;
    const paragraph = container.get(0) as Y.XmlElement;
    const yText = paragraph.get(0) as Y.XmlText;
    blocks.push({
      id: container.getAttribute("id"),
      type: "paragraph",
      props: { textColor: "default", backgroundColor: "default", textAlignment: "left" },
      content: [{ type: "text", text: yText.toString(), styles: {} }],
      children: [],
    });
  }
  return blocks;
}

function mutateParagraph(doc: Y.Doc, index: number, inserted: string): Uint8Array {
  const parts: Uint8Array[] = [];
  const onUpdate = (update: Uint8Array) => {
    parts.push(update);
  };
  doc.on("updateV2", onUpdate);
  try {
    doc.transact(() => {
      const frag = doc.getXmlFragment("body");
      const container = frag.get(index % frag.length) as Y.XmlElement;
      const paragraph = container.get(0) as Y.XmlElement;
      const yText = paragraph.get(0) as Y.XmlText;
      const pos = Math.min(8, yText.length);
      yText.insert(pos, inserted);
      if (yText.length > 220) yText.delete(pos + 24, 20);
    });
  } finally {
    doc.off("updateV2", onUpdate);
  }
  return parts.length === 1 ? requireValue(parts[0]) : Y.mergeUpdatesV2(parts);
}

function digestBodyText(doc: Y.Doc) {
  const frag = doc.getXmlFragment("body");
  let out = "";
  for (let i = 0; i < frag.length; i++) {
    const container = frag.get(i) as Y.XmlElement;
    const paragraph = container.get(0) as Y.XmlElement;
    out += (paragraph.get(0) as Y.XmlText).toString();
  }
  return out;
}

async function sealUncompressedItem(
  vmk: CryptoKey,
  vaultId: string,
  id: string,
  value: unknown,
  navigation?: EncryptedItem["navigation"],
): Promise<EncryptedItem> {
  const meta = {
    id,
    vaultId,
    revisionId: crypto.randomUUID(),
    cryptoVersion: 1 as const,
    keyVersion: 1,
    updatedAt: Date.now(),
    deleted: false,
  };
  const raw = crypto.getRandomValues(new Uint8Array(32));
  const key = await crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
  const aad = (purpose: string) =>
    JSON.stringify([
      "veylo",
      1,
      purpose,
      meta.vaultId,
      meta.id,
      meta.revisionId,
      meta.keyVersion,
      meta.updatedAt,
      meta.deleted,
    ]);
  try {
    return encryptedItemSchema.parse({
      ...meta,
      ...(navigation ? { navigation } : {}),
      wrappedKey: await seal(vmk, raw, aad("item-key")),
      content: await seal(key, encoder.encode(JSON.stringify(value)), aad("content")),
    });
  } finally {
    raw.fill(0);
  }
}

async function encodeStrategyItem({
  strategy,
  key,
  vaultId,
  pageId,
  doc,
  navigation,
  version,
  txDelta,
  baseItem,
}: {
  strategy: Strategy;
  key: CryptoKey;
  vaultId: string;
  pageId: string;
  doc: Y.Doc;
  navigation: EncryptedItem["navigation"];
  version: number;
  txDelta?: Uint8Array;
  baseItem: ReturnType<typeof createItem>;
}) {
  if (strategy === "baseline") {
    const payload = {
      ...baseItem,
      blocks: extractBlocks(doc),
      crdt: { v: 1, base: pageId, state: encode(Y.encodeStateAsUpdate(doc)) },
    };
    return sealUncompressedItem(key, vaultId, pageId, payload, navigation);
  }
  if (strategy === "optionA") {
    if (doc.getMap("page").has("blocks")) doc.getMap("page").delete("blocks");
    const payload = {
      ...baseItem,
      blocks: extractBlocks(doc),
      crdt: { v: 1, base: pageId, state: encode(Y.encodeStateAsUpdate(doc)) },
    };
    return sealUncompressedItem(key, vaultId, pageId, payload, navigation);
  }
  if (doc.getMap("page").has("blocks")) doc.getMap("page").delete("blocks");
  if (strategy === "optionC" || version === 1 || version % CHECKPOINT_INTERVAL === 1 || !txDelta) {
    const payload = {
      ...baseItem,
      blocks: extractBlocks(doc),
      crdt: { v: 2, base: pageId, state: encode(compressBytes(Y.encodeStateAsUpdateV2(doc))) },
    };
    return encryptItem(key, vaultId, 1, pageId, payload, false, navigation);
  }
  const payload = {
    kind: "delta",
    v: 2,
    base: pageId,
    baseVersion: version - 1,
    delta: encode(txDelta),
  };
  return encryptItem(key, vaultId, 1, pageId, payload, false, navigation);
}

async function applyStrategyItem(
  strategy: Strategy,
  key: CryptoKey,
  targetDoc: Y.Doc,
  encrypted: EncryptedItem,
) {
  const plain = recordSchema.parse(await decryptItem(key, encrypted));
  if (plain.kind === "delta") {
    const bytes = decode(String(plain.delta));
    Y.applyUpdateV2(targetDoc, bytes, "remote");
    return;
  }
  const crdt = recordSchema.parse(plain.crdt);
  if (strategy === "baseline" || strategy === "optionA" || crdt.v === 1) {
    Y.applyUpdate(targetDoc, decode(String(crdt.state)), "remote");
    return;
  }
  const raw = decompressBytes(decode(String(crdt.state)));
  try {
    Y.applyUpdateV2(targetDoc, raw, "remote");
  } finally {
    raw.fill(0);
  }
}

function nextMessage(socket: Socket, predicate: (frame: Frame) => boolean) {
  return new Promise<Frame>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("WS timeout")), 15_000);
    const handler = ({ data }: { data: unknown }) => {
      try {
        if (typeof data !== "string") throw new Error("Expected string frame");
        const parsed = pageSocketMessageSchema.parse(JSON.parse(data));
        if (!predicate(parsed)) return;
        clearTimeout(timer);
        socket.removeEventListener("message", handler);
        resolve(parsed);
      } catch (error) {
        clearTimeout(timer);
        socket.removeEventListener("message", handler);
        reject(error);
      }
    };
    socket.addEventListener("message", handler);
  });
}

async function connectSocket(runtime: Runtime, cookie: string) {
  const res = await runtime.dispatchFetch(`${origin}/api/sync/socket?notify=selective`, {
    headers: { Cookie: cookie, Origin: origin, Upgrade: "websocket" },
  });
  const socket = requireValue(res.webSocket);
  socket.accept();
  return socket;
}

async function subscribePage(socket: Socket, pageId: string, cursor = 0) {
  const waiter = nextMessage(socket, (m) => m.type === "history");
  socket.send(
    JSON.stringify({ type: "read", id: crypto.randomUUID(), cursor, pageId, selection: 1 }),
  );
  const frame = await waiter;
  if (frame.type !== "history") throw new Error("Subscribe failed");
  return frame.history;
}

async function pullPageStream(socket: Socket, pageId: string, startCursor: number) {
  const events: SyncEvent[] = [];
  let cursor = startCursor;
  let roundTrips = 0;
  let more = true;
  while (more) {
    const id = crypto.randomUUID();
    const waiter = nextMessage(socket, (m) => m.type === "history" && m.id === id);
    socket.send(JSON.stringify({ type: "read", id, cursor, pageId }));
    const frame = await waiter;
    if (frame.type !== "history") throw new Error("Expected history frame");
    roundTrips++;
    const page = streamPageSchema.parse(frame.history);
    for (const ev of page.events) {
      if ("item" in ev) events.push(ev);
    }
    cursor = page.cursor;
    more = page.more;
  }
  return { events, roundTrips };
}

async function pushOverSocket(socket: Socket, mutation: { id: string; baseVersion: number; item: EncryptedItem }) {
  const waiter = nextMessage(
    socket,
    (m) => (m.type === "saved" || m.type === "error") && m.mutationId === mutation.id,
  );
  socket.send(JSON.stringify(mutation));
  return waiter;
}

async function setupEnv(worker: string, details: boolean, metrics: Metric[]) {
  const runtime = await createRuntime(worker, details, metrics, 0);
  const db = await runtime.getD1Database("DB");
  const { bundle, tokens, clearance } = await seed(db, 2);
  const vaultId = requireValue(bundle.vaults[0]).id;
  const key = itemKey(await unlock(bundle, password), { vaultId, keyVersion: 1 });
  const cookies = tokens.map((token) => `veylo_session=${token}; veylo_human=${clearance}`);
  const baseItem = {
    ...createItem(),
    title: "CRDT Sync Strategy Benchmark",
    tags: ["sync", "benchmark"],
  };
  const navigation = await encryptPageMetadata(
    key,
    { id: baseItem.id, vaultId, keyVersion: 1, deleted: false },
    pageMetadata.parse(baseItem),
  );
  return { runtime, db, bundle, vaultId, key, cookies, baseItem, navigation };
}

async function d1SizeBytes(db: Awaited<ReturnType<Runtime["getD1Database"]>>) {
  const res = await db.prepare("SELECT 1").run();
  return res.meta.size_after ?? 0;
}

function summarizeDurations(values: number[]) {
  const sorted = values.toSorted((a, b) => a - b);
  return {
    p50Ms: +requireValue(sorted[Math.ceil(sorted.length * 0.5) - 1]).toFixed(2),
    p95Ms: +requireValue(sorted[Math.ceil(sorted.length * 0.95) - 1]).toFixed(2),
  };
}

function summarizeMetrics(metrics: Metric[]) {
  const d1 = metrics.filter((m) => m.performance === "d1");
  const batches = metrics.filter((m) => m.performance === "d1Batch");
  const d1Calls = d1.length + batches.length - batches.reduce((acc, b) => acc + b.statements, 0);
  const wsFrames = metrics.filter(
    (m): m is Extract<Metric, { bytes?: number }> =>
      m.performance === "wsReceived" || m.performance === "wsSent" || m.performance === "wsDelivery",
  );
  const wsPayloadBytes = wsFrames.reduce((acc, m) => acc + (m.bytes ?? 0), 0);
  const doFetch = metrics.filter((m) => m.performance === "doFetch").length;
  const wsReceived = metrics.filter((m) => m.performance === "wsReceived").length;
  return {
    wsPayloadBytes,
    wsReceived,
    wsSent: metrics.filter((m) => m.performance === "wsSent").length,
    wsDelivery: metrics.filter((m) => m.performance === "wsDelivery").length,
    doFetch,
    doBillableRequests: +(doFetch + wsReceived / 20).toFixed(2),
    d1Calls,
    d1Statements: d1.length,
    d1RowsRead: d1.reduce((acc, m) => acc + m.rowsRead, 0),
    d1RowsWritten: d1.reduce((acc, m) => acc + m.rowsWritten, 0),
  };
}

async function runContinuousTyping(worker: string, strategy: Strategy, details: boolean) {
  const metrics: Metric[] = [];
  const env = await setupEnv(worker, details, metrics);
  const { runtime, db, vaultId, key, cookies, baseItem, navigation } = env;
  const { doc, nextWords } = makeInitialDoc(baseItem.id);
  const peerDoc = new Y.Doc();
  const initialItem = await encodeStrategyItem({
    strategy,
    key,
    vaultId,
    pageId: baseItem.id,
    doc,
    navigation,
    version: 1,
    baseItem,
  });
  await db
    .prepare("INSERT INTO items VALUES (?, ?, ?, ?, 1, 1, 1, ?, 0, ?)")
    .bind(baseItem.id, env.bundle.id, vaultId, initialItem.revisionId, initialItem.updatedAt, JSON.stringify(initialItem))
    .run();
  await applyStrategyItem(strategy, key, peerDoc, initialItem);

  const sender = await connectSocket(runtime, cookies[0]);
  const peer = await connectSocket(runtime, cookies[1]);
  try {
    await subscribePage(peer, baseItem.id, 1);
    await Bun.sleep(50);
    const sizeBefore = await d1SizeBytes(db);
    const startIdx = metrics.length;
    const durations: number[] = [];
    let lastItemBytes = 0;

    for (let step = 2; step <= 31; step++) {
      const txDelta = mutateParagraph(doc, step, ` ${nextWords(5)}`);
      const encrypted = await encodeStrategyItem({
        strategy,
        key,
        vaultId,
        pageId: baseItem.id,
        doc,
        navigation,
        version: step,
        txDelta,
        baseItem,
      });
      lastItemBytes = encoder.encode(JSON.stringify(encrypted)).byteLength;
      const deliveredWait = nextMessage(peer, (m) => m.type === "update");
      const t0 = performance.now();
      const ack = await pushOverSocket(sender, {
        id: encrypted.revisionId,
        baseVersion: step - 1,
        item: encrypted,
      });
      if (ack.type !== "saved") throw new Error(`Expected saved, got ${ack.type}`);
      const delivered = await deliveredWait;
      if (delivered.type === "update" && "item" in delivered.event)
        await applyStrategyItem(strategy, key, peerDoc, delivered.event.item);
      durations.push(performance.now() - t0);
    }
    await Bun.sleep(100);
    if (digestBodyText(doc) !== digestBodyText(peerDoc))
      throw new Error(`Convergence mismatch in continuousTyping for ${strategy}`);
    const sizeAfter = await d1SizeBytes(db);
    return {
      ...(details ? summarizeMetrics(metrics.slice(startIdx)) : summarizeDurations(durations)),
      lastItemBytes,
      d1StorageDeltaBytes: sizeAfter - sizeBefore,
    };
  } finally {
    sender.close(1000);
    peer.close(1000);
    doc.destroy();
    peerDoc.destroy();
    await runtime.dispose();
  }
}

async function runLongLivedPage(worker: string, strategy: Strategy, details: boolean) {
  const metrics: Metric[] = [];
  const env = await setupEnv(worker, details, metrics);
  const { runtime, db, vaultId, key, cookies, baseItem, navigation } = env;
  const init = makeInitialDoc(baseItem.id);
  let doc = init.doc;
  const { nextWords } = init;

  const peerDoc = new Y.Doc();
  const sizeAtEmpty = await d1SizeBytes(db);
  const v1Item = await encodeStrategyItem({
    strategy,
    key,
    vaultId,
    pageId: baseItem.id,
    doc,
    navigation,
    version: 1,
    baseItem,
  });
  await db
    .prepare("INSERT INTO items VALUES (?, ?, ?, ?, 1, 1, 1, ?, 0, ?)")
    .bind(baseItem.id, env.bundle.id, vaultId, v1Item.revisionId, v1Item.updatedAt, JSON.stringify(v1Item))
    .run();
  await applyStrategyItem(strategy, key, peerDoc, v1Item);

  let lastCheckpoint = v1Item;
  const batch: D1PreparedStatement[] = [];
  for (let v = 2; v <= 300; v++) {
    if (v % 10 === 0) {
      const s = Y.encodeStateAsUpdateV2(doc);
      doc.destroy();
      doc = new Y.Doc();
      Y.applyUpdateV2(doc, s);
    }
    const txDelta = mutateParagraph(doc, v, ` ${nextWords(5)}`);
    const enc = await encodeStrategyItem({
      strategy,
      key,
      vaultId,
      pageId: baseItem.id,
      doc,
      navigation,
      version: v,
      txDelta,
      baseItem,
    });
    if (strategy === "optionB_proto" && v % CHECKPOINT_INTERVAL === 1) lastCheckpoint = enc;
    batch.push(
      db
        .prepare("UPDATE items SET revision_id = ?, updated_at = ?, version = ?, ciphertext = ? WHERE id = ?")
        .bind(enc.revisionId, enc.updatedAt, v, JSON.stringify(enc), baseItem.id),
    );
    if (batch.length === 25) await db.batch(batch.splice(0));
  }
  if (batch.length) await db.batch(batch);
  // Seed peerDoc cleanly to version 300
  if (strategy === "optionB_proto") {
    const startChk = Math.floor((300 - 1) / CHECKPOINT_INTERVAL) * CHECKPOINT_INTERVAL + 1;
    await applyStrategyItem(strategy, key, peerDoc, lastCheckpoint);
    const tail = await db
      .prepare("SELECT ciphertext FROM sync_events WHERE item_id = ? AND version > ? ORDER BY version")
      .bind(baseItem.id, startChk)
      .all<{ ciphertext: string }>();
    for (const row of tail.results)
      await applyStrategyItem(strategy, key, peerDoc, encryptedItemSchema.parse(JSON.parse(row.ciphertext)));
  } else {
    Y.applyUpdateV2(peerDoc, Y.encodeStateAsUpdateV2(doc));
  }
  const sizeAfterHistory = await d1SizeBytes(db);

  const sender = await connectSocket(runtime, cookies[0]);
  const peer = await connectSocket(runtime, cookies[1]);
  try {
    await subscribePage(peer, baseItem.id, 300);
    await Bun.sleep(50);
    const startIdx = metrics.length;
    const durations: number[] = [];
    let steadyBytes = 0;

    for (let v = 301; v <= 330; v++) {
      const txDelta = mutateParagraph(doc, v, ` ${nextWords(5)}`);
      const enc = await encodeStrategyItem({
        strategy,
        key,
        vaultId,
        pageId: baseItem.id,
        doc,
        navigation,
        version: v,
        txDelta,
        baseItem,
      });
      steadyBytes = encoder.encode(JSON.stringify(enc)).byteLength;
      const deliveredWait = nextMessage(peer, (m) => m.type === "update");
      const t0 = performance.now();
      const ack = await pushOverSocket(sender, { id: enc.revisionId, baseVersion: v - 1, item: enc });
      if (ack.type !== "saved") throw new Error(`Expected saved at v=${v}, got ${ack.type}`);
      const delivered = await deliveredWait;
      if (delivered.type === "update" && "item" in delivered.event)
        await applyStrategyItem(strategy, key, peerDoc, delivered.event.item);
      durations.push(performance.now() - t0);
    }
    await Bun.sleep(100);
    if (digestBodyText(doc) !== digestBodyText(peerDoc))
      throw new Error(`Convergence mismatch in longLivedPage for ${strategy}`);
    const sizeAfterSteady = await d1SizeBytes(db);
    return {
      ...(details ? summarizeMetrics(metrics.slice(startIdx)) : summarizeDurations(durations)),
      steadyItemBytes: steadyBytes,
      history300D1Bytes: sizeAfterHistory - sizeAtEmpty,
      steady30D1Bytes: sizeAfterSteady - sizeAfterHistory,
    };
  } finally {
    sender.close(1000);
    peer.close(1000);
    doc.destroy();
    peerDoc.destroy();
    await runtime.dispose();
  }
}

async function runConcurrentTwoDevice(worker: string, strategy: Strategy, details: boolean) {
  const metrics: Metric[] = [];
  const env = await setupEnv(worker, details, metrics);
  const { runtime, db, vaultId, key, cookies, baseItem, navigation } = env;
  const { doc: docA, nextWords } = makeInitialDoc(baseItem.id);
  const docB = new Y.Doc();
  const v1 = await encodeStrategyItem({
    strategy,
    key,
    vaultId,
    pageId: baseItem.id,
    doc: docA,
    navigation,
    version: 1,
    baseItem,
  });
  await db
    .prepare("INSERT INTO items VALUES (?, ?, ?, ?, 1, 1, 1, ?, 0, ?)")
    .bind(baseItem.id, env.bundle.id, vaultId, v1.revisionId, v1.updatedAt, JSON.stringify(v1))
    .run();
  await applyStrategyItem(strategy, key, docB, v1);

  const sockA = await connectSocket(runtime, cookies[0]);
  const sockB = await connectSocket(runtime, cookies[1]);
  try {
    await subscribePage(sockA, baseItem.id, 1);
    await subscribePage(sockB, baseItem.id, 1);
    await Bun.sleep(50);
    const startIdx = metrics.length;
    const durations: number[] = [];
    let headVersion = 1;
    let extraReads = 0;

    for (let round = 0; round < 10; round++) {
      const roundBase = headVersion;
      const t0 = performance.now();
      // Device A commits 2 edits (version+1, version+2) while Device B edits concurrently on roundBase.
      for (let k = 1; k <= 2; k++) {
        const txDeltaA = mutateParagraph(docA, 0, ` A${round}_${k}`);
        const encA = await encodeStrategyItem({
          strategy,
          key,
          vaultId,
          pageId: baseItem.id,
          doc: docA,
          navigation,
          version: headVersion + 1,
          txDelta: txDeltaA,
          baseItem,
        });
        const ackA = await pushOverSocket(sockA, {
          id: encA.revisionId,
          baseVersion: headVersion,
          item: encA,
        });
        if (ackA.type !== "saved") throw new Error("Expected A save");
        headVersion = ackA.version;
      }

      const txDeltaB = mutateParagraph(docB, 1, ` B${round}`);
      const encB1 = await encodeStrategyItem({
        strategy,
        key,
        vaultId,
        pageId: baseItem.id,
        doc: docB,
        navigation,
        version: roundBase + 1,
        txDelta: txDeltaB,
        baseItem,
      });
      const resB = await pushOverSocket(sockB, {
        id: encB1.revisionId,
        baseVersion: roundBase,
        item: encB1,
      });
      if (resB.type !== "error" || resB.status !== 409) throw new Error("Expected 409 conflict");

      if (strategy === "optionB_proto") {
        // Option B delta cannot reconstruct missing roundBase+1 without fetching the delta chain!
        const pulled = await pullPageStream(sockB, baseItem.id, roundBase);
        extraReads += pulled.roundTrips;
        for (const ev of pulled.events) await applyStrategyItem(strategy, key, docB, ev.item);
      } else {
        const conflictData = recordSchema.parse(resB.data);
        await applyStrategyItem(strategy, key, docB, encryptedItemSchema.parse(conflictData.item));
      }

      const mergedItem = await encodeStrategyItem({
        strategy,
        key,
        vaultId,
        pageId: baseItem.id,
        doc: docB,
        navigation,
        version: headVersion + 1,
        txDelta: strategy === "optionB_proto" ? txDeltaB : undefined,
        baseItem,
      });

      const waitA = nextMessage(sockA, (m) => m.type === "update");
      const ackB = await pushOverSocket(sockB, {
        id: mergedItem.revisionId,
        baseVersion: headVersion,
        item: mergedItem,
      });
      if (ackB.type !== "saved") throw new Error("Expected merged B save");
      headVersion = ackB.version;
      const updateA = await waitA;
      if (updateA.type === "update" && "item" in updateA.event)
        await applyStrategyItem(strategy, key, docA, updateA.event.item);
      durations.push(performance.now() - t0);
      void nextWords;
    }
    await Bun.sleep(100);
    if (digestBodyText(docA) !== digestBodyText(docB))
      throw new Error(`Convergence mismatch in concurrentTwoDevice for ${strategy}`);
    return {
      ...(details ? summarizeMetrics(metrics.slice(startIdx)) : summarizeDurations(durations)),
      extraConflictReadTrips: extraReads,
    };
  } finally {
    sockA.close(1000);
    sockB.close(1000);
    docA.destroy();
    docB.destroy();
    await runtime.dispose();
  }
}

async function runLongOfflineRecovery(worker: string, strategy: Strategy, details: boolean) {
  const metrics: Metric[] = [];
  const env = await setupEnv(worker, details, metrics);
  const { runtime, db, vaultId, key, cookies, baseItem, navigation } = env;
  const { doc: docA, nextWords } = makeInitialDoc(baseItem.id);
  const docB = new Y.Doc();
  const v1 = await encodeStrategyItem({
    strategy,
    key,
    vaultId,
    pageId: baseItem.id,
    doc: docA,
    navigation,
    version: 1,
    baseItem,
  });
  await db
    .prepare("INSERT INTO items VALUES (?, ?, ?, ?, 1, 1, 1, ?, 0, ?)")
    .bind(baseItem.id, env.bundle.id, vaultId, v1.revisionId, v1.updatedAt, JSON.stringify(v1))
    .run();
  await applyStrategyItem(strategy, key, docB, v1);

  const batch: D1PreparedStatement[] = [];
  for (let v = 2; v <= 101; v++) {
    const txDelta = mutateParagraph(docA, v, ` ${nextWords(5)}`);
    const enc = await encodeStrategyItem({
      strategy,
      key,
      vaultId,
      pageId: baseItem.id,
      doc: docA,
      navigation,
      version: v,
      txDelta,
      baseItem,
    });
    batch.push(
      db
        .prepare("UPDATE items SET revision_id = ?, updated_at = ?, version = ?, ciphertext = ? WHERE id = ?")
        .bind(enc.revisionId, enc.updatedAt, v, JSON.stringify(enc), baseItem.id),
    );
    if (batch.length === 25) await db.batch(batch.splice(0));
  }
  if (batch.length) await db.batch(batch);

  const peer = await connectSocket(runtime, cookies[1]);
  try {
    await Bun.sleep(50);
    const startIdx = metrics.length;
    const durations: number[] = [];
    const t0 = performance.now();
    const pulled = await pullPageStream(peer, baseItem.id, 1);
    for (const ev of pulled.events) await applyStrategyItem(strategy, key, docB, ev.item);
    durations.push(performance.now() - t0);
    await Bun.sleep(80);
    if (pulled.events.length !== 100)
      throw new Error(`Expected 100 offline events, got ${pulled.events.length}`);
    if (digestBodyText(docA) !== digestBodyText(docB))
      throw new Error(`Convergence mismatch in longOfflineRecovery for ${strategy}`);
    return {
      ...(details ? summarizeMetrics(metrics.slice(startIdx)) : summarizeDurations(durations)),
      pulledEvents: pulled.events.length,
      roundTrips: pulled.roundTrips,
    };
  } finally {
    peer.close(1000);
    docA.destroy();
    docB.destroy();
    await runtime.dispose();
  }
}

const worker = await buildWorker();
const output: Record<string, unknown> = {
  environment: {
    revision: Bun.spawnSync(["git", "rev-parse", "HEAD"], { stderr: "ignore" })
      .stdout.toString()
      .trim(),
    platform: process.platform,
    arch: process.arch,
    bun: Bun.version,
  },
  strategies: {},
};

const results: Record<string, unknown> = {};
for (const strategy of strategies) {
  console.error(`Benchmarking strategy: ${strategy}`);
  results[strategy] = {
    continuousTyping: {
      timing: await runContinuousTyping(worker, strategy, false),
      profile: await runContinuousTyping(worker, strategy, true),
    },
    longLivedPage: {
      timing: await runLongLivedPage(worker, strategy, false),
      profile: await runLongLivedPage(worker, strategy, true),
    },
    concurrentTwoDevice: {
      timing: await runConcurrentTwoDevice(worker, strategy, false),
      profile: await runConcurrentTwoDevice(worker, strategy, true),
    },
    longOfflineRecovery: {
      timing: await runLongOfflineRecovery(worker, strategy, false),
      profile: await runLongOfflineRecovery(worker, strategy, true),
    },
  };
}
output.strategies = results;
console.log(JSON.stringify(output, null, 2));

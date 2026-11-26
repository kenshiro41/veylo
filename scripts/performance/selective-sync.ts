import * as vb from "valibot";
import { resolve as resolvePath } from "node:path";
import { pathToFileURL } from "node:url";
import {
  encode,
  encryptItem,
  encryptPageMetadata,
  decryptItem,
  unlock,
  itemKey,
} from "../../packages/crypto/src/index";
import { createItem, pageMetadata } from "../../packages/core/src/index";
import { pageSocketMessageSchema, pullSchema, requireValue } from "../../packages/shared/src/index";
import {
  buildWorker,
  createRuntime,
  type Metric,
  origin,
  password,
  seed,
  seedRevision,
} from "./runtime";
import { summary, type Result } from "./report";

const samples = 30;
const baseline = process.argv[2];
type Runtime = Awaited<ReturnType<typeof createRuntime>>;
type Socket = NonNullable<Awaited<ReturnType<Runtime["dispatchFetch"]>>["webSocket"]>;
type Scenario = Awaited<ReturnType<typeof prepare>>;

function next(socket: Socket) {
  return new Promise<ReturnType<typeof pageSocketMessageSchema.parse>>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("WS delivery timed out")), 5_000);
    socket.addEventListener(
      "message",
      ({ data }) => {
        clearTimeout(timer);
        try {
          if (typeof data !== "string") throw new Error("Expected a WS text frame");
          resolve(vb.parse(pageSocketMessageSchema, JSON.parse(data)));
        } catch (error) {
          reject(error);
        }
      },
      { once: true },
    );
  });
}
async function connect(runtime: Runtime, cookie: string, selective: boolean) {
  const response = await runtime.dispatchFetch(
    `${origin}/api/sync/socket${selective ? "?notify=selective" : ""}`,
    {
      headers: { Cookie: cookie, Origin: origin, Upgrade: "websocket" },
    },
  );
  const socket = requireValue(response.webSocket);
  socket.accept();
  return socket;
}
async function subscribe(socket: Socket, pageId: string) {
  const response = next(socket);
  socket.send(
    JSON.stringify({ type: "read", id: crypto.randomUUID(), cursor: 1, pageId, selection: 1 }),
  );
  if ((await response).type !== "history") throw new Error("Subscription failed");
}
async function httpPull(runtime: Runtime, cookie: string, cursor: number) {
  const started = performance.now();
  const response = await runtime.dispatchFetch(`${origin}/api/sync?cursor=${cursor}`, {
    headers: { Cookie: cookie },
  });
  const wire = await response.text();
  const page = vb.parse(pullSchema, JSON.parse(wire));
  return {
    page,
    sample: {
      ms: performance.now() - started,
      status: response.status,
      route: "GET /api/sync",
      bytes: new TextEncoder().encode(wire).length,
      events: page.events.length,
    },
  };
}
async function prepare(worker: string, details: boolean, metrics: Metric[], selective: boolean) {
  const runtime = await createRuntime(worker, details, metrics, 0);
  const db = await runtime.getD1Database("DB");
  const migrations = selective
    ? undefined
    : pathToFileURL(resolvePath(requireValue(baseline), "packages/db/migrations") + "/");
  const { bundle, tokens, clearance } = await seed(db, 2, migrations);
  const vaultId = requireValue(bundle.vaults[0]).id;
  const key = itemKey(await unlock(bundle, password), { vaultId, keyVersion: 1 });
  const cookies = tokens.map((token) => `veylo_session=${token}; veylo_human=${clearance}`);
  const pages = await Promise.all(
    [createItem(), createItem()].map(async (item) => {
      const ref = { id: item.id, vaultId, keyVersion: 1, deleted: false };
      const navigation = selective
        ? await encryptPageMetadata(key, ref, vb.parse(pageMetadata, item))
        : undefined;
      const encrypted = await encryptItem(key, vaultId, 1, item.id, item, false, navigation);
      const seedPage = selective
        ? seedRevision(db, bundle.id, encrypted, 1)
        : db
            .prepare("insert into items values (?, ?, ?, ?, 1, 1, 1, 0, 0, ?)")
            .bind(item.id, bundle.id, vaultId, encrypted.revisionId, JSON.stringify(encrypted));
      await seedPage.run();
      const cursor = await db
        .prepare("select cursor from sync_events where item_id=?")
        .bind(item.id)
        .first<number>("cursor");
      return { item, navigation, cursor: requireValue(cursor) };
    }),
  );
  return { runtime, pages, key, vaultId, cookies };
}

async function measure(worker: string, selective: boolean, samePage: boolean, details: boolean) {
  const metrics: Metric[] = [];
  const scenario = await prepare(worker, details, metrics, selective);
  const { runtime, pages, cookies } = scenario;
  const sender = await connect(runtime, cookies[0], selective);
  const peer = await connect(runtime, cookies[1], selective);
  try {
    if (selective) await subscribe(peer, pages[samePage ? 0 : 1].item.id);
    await Bun.sleep(150);
    const startMetrics = metrics.length;
    let cursor = Math.max(...pages.map((page) => page.cursor));
    const results: Result[] = [];
    const operation = samePage ? "samePage" : "otherPage";
    const deliveriesExpected = !selective || samePage;
    let deliveries = 0;
    peer.addEventListener("message", () => deliveries++);
    const ciphertext = encode(crypto.getRandomValues(new Uint8Array(4096)));
    for (let version = 1; version <= samples; version++) {
      const start = performance.now();
      const saved = await save(
        scenario,
        { sender, peer: deliveriesExpected ? peer : undefined },
        { cursor, version, ciphertext },
      );
      const http = saved.sample ? [saved.sample] : [];
      cursor = saved.cursor;
      results.push({ operation, ms: performance.now() - start, http, worker: [], client: [] });
    }
    await Bun.sleep(240);
    if (deliveries !== (deliveriesExpected ? samples : 0))
      throw new Error("Unexpected delivery count");
    requireValue(results.at(-1)).worker = metrics.slice(startMetrics);
    return results;
  } finally {
    sender.close(1000);
    peer.close(1000);
    await runtime.dispose();
  }
}

async function save(
  { runtime, pages, cookies, key, vaultId }: Scenario,
  { sender, peer }: { sender: Socket; peer?: Socket },
  { cursor, version, ciphertext }: { cursor: number; version: number; ciphertext: string },
) {
  const { item, navigation } = pages[0];
  const value = { ...item, blocks: [ciphertext, version] };
  const encrypted = await encryptItem(key, vaultId, 1, item.id, value, false, navigation);
  const received = peer && next(peer);
  const ack = next(sender);
  sender.send(JSON.stringify({ id: encrypted.revisionId, item: encrypted, baseVersion: version }));
  const response = await ack;
  const savedVersion =
    response.type === "saved"
      ? response.version
      : response.type === "ack"
        ? response.event.version
        : 0;
  if (savedVersion !== version + 1) throw new Error("Invalid ACK");
  if (!received) return { cursor };
  const result = await confirmDelivery(runtime, cookies[1], await received, cursor);
  const verified = await decryptItem(key, result.event.item);
  if (JSON.stringify(verified) !== JSON.stringify(value)) throw new Error("Inconsistent delivery");
  return { cursor: result.event.cursor, sample: result.sample };
}

async function confirmDelivery(
  runtime: Runtime,
  cookie: string,
  delivered: Awaited<ReturnType<typeof next>>,
  cursor: number,
) {
  if (delivered.type === "update" && "item" in delivered.event) return { event: delivered.event };
  if (delivered.type !== "sync") throw new Error("Unexpected update");
  const { page, sample } = await httpPull(runtime, cookie, cursor);
  return {
    event: requireValue(page.events.find((event) => event.cursor === delivered.cursor)),
    sample,
  };
}

async function buildBaseline(directory: string) {
  const built = await Bun.build({
    entrypoints: [resolvePath(directory, "scripts/performance/worker.ts")],
    target: "browser",
    format: "esm",
  });
  if (!built.success) throw new AggregateError(built.logs);
  return requireValue(built.outputs[0]).text();
}

const results = [];
for (const selective of baseline ? [false, true] : [true]) {
  const worker = selective ? await buildWorker() : await buildBaseline(requireValue(baseline));
  for (const details of [false, true]) {
    const resultsByPage = [
      await measure(worker, selective, true, details),
      await measure(worker, selective, false, details),
    ];
    results.push({ selective, details, samples, results: summary(resultsByPage, details) });
  }
}
console.log(JSON.stringify(results, null, 2));

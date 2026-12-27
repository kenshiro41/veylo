import * as v from "valibot";
import {
  conflictSchema,
  eventSchema,
  pageSocketMessageSchema,
  pullSchema,
  requireValue,
  type Mutation,
  type SyncEvent,
} from "../../packages/shared/src/index";
import { createItem, pageMetadata } from "../../packages/core/src/index";
import {
  decryptItem,
  encryptItem,
  encryptPageMetadata,
  itemKey,
  unlock,
} from "../../packages/crypto/src/index";
import { encryptedItem } from "../../tests/fixtures/encrypted";
import { summary, type Result } from "./report";
import { buildWorker, createRuntime, origin, seed, type Metric } from "./runtime";

type Runtime = Awaited<ReturnType<typeof createRuntime>>;
type Status = 200 | 409;
type SaveKind = "samePage100" | "body100" | "navigation100";
type BurstSession = {
  headers: Record<string, string>;
  peerCookie: string;
  key: CryptoKey;
  vaultId: string;
};

function newMutation(vaultId: string, id?: string) {
  const item = encryptedItem({ vaultId, ...(id ? { id } : {}) });
  return { id: item.revisionId, item, baseVersion: 0 };
}

async function post(
  runtime: Runtime,
  headers: Record<string, string>,
  mutation: Mutation,
  status: Status,
) {
  const request = JSON.stringify(mutation);
  const start = performance.now();
  const response = await runtime.dispatchFetch(`${origin}/api/sync`, {
    method: "POST",
    headers,
    body: request,
  });
  if (response.status !== status) throw new Error(`PERF push returned ${response.status}`);
  const body = await response.text();
  const data: unknown = JSON.parse(body);
  const event = status === 200 ? v.parse(eventSchema, data) : undefined;
  const item = event?.item ?? v.parse(conflictSchema, data).item;
  if (item.id !== mutation.item.id) throw new Error("PERF push returned a different item");
  if (event && (event.mutationId !== mutation.id || item.revisionId !== mutation.id))
    throw new Error("PERF wrong acknowledgement");
  return {
    event,
    sample: {
      status,
      route: "POST /api/sync",
      ms: performance.now() - start,
      bytes: new TextEncoder().encode(request + body).byteLength,
    },
  };
}

async function prepareBurst(
  runtime: Runtime,
  { headers, key, vaultId }: BurstSession,
  kind: SaveKind,
) {
  const item = createItem();
  const pageId = item.id;
  if (kind === "samePage100")
    return {
      kind,
      pageId,
      mutations: Array.from({ length: 100 }, (_, baseVersion) => ({
        ...newMutation(vaultId, pageId),
        baseVersion,
      })),
    };
  const reference = { id: pageId, vaultId, keyVersion: 1, deleted: false };
  const navigation = await encryptPageMetadata(key, reference, v.parse(pageMetadata, item));
  const initial = await encryptItem(key, vaultId, 1, pageId, item, false, navigation);
  const created = await post(
    runtime,
    headers,
    { id: initial.revisionId, item: initial, baseVersion: 0 },
    200,
  );
  const mutations = await Promise.all(
    Array.from({ length: 100 }, async (_, index) => {
      const version = index + 2;
      const value =
        kind === "body100"
          ? { ...item, blocks: [`Synthetic body ${version}`] }
          : { ...item, title: `Synthetic title ${version}` };
      const metadata =
        kind === "body100"
          ? navigation
          : await encryptPageMetadata(key, reference, v.parse(pageMetadata, value));
      const revision = await encryptItem(key, vaultId, 1, pageId, value, false, metadata);
      return { id: revision.revisionId, item: revision, baseVersion: version - 1 };
    }),
  );
  return { kind, pageId, mutations, checkpoint: requireValue(created.event).cursor };
}

async function verifyBurst(
  runtime: Runtime,
  peerCookie: string,
  { events, cursors, checkpoint }: { events: SyncEvent[]; cursors: number[]; checkpoint?: number },
) {
  const latest = requireValue(events.at(-1)).cursor;
  if (cursors.length !== 100 || events.some((event) => !cursors.includes(event.cursor)))
    throw new Error("PERF peer received an incorrect set of notifications");
  const pulled = await runtime.dispatchFetch(
    `${origin}/api/sync?cursor=${checkpoint ?? latest - 100}`,
    {
      headers: { Cookie: peerCookie },
    },
  );
  const history = v.parse(pullSchema, await pulled.json());
  if (
    history.cursor !== latest ||
    history.events.length !== 100 ||
    history.events.some((event, index) => JSON.stringify(event) !== JSON.stringify(events[index]))
  )
    throw new Error("PERF peer could not recover all versions in order after disconnect");
  return history.events;
}

async function measurePageBurst(
  runtime: Runtime,
  { headers, peerCookie }: BurstSession,
  burst: Awaited<ReturnType<typeof prepareBurst>>,
  metrics: Metric[],
) {
  const { checkpoint, pageId, mutations } = burst;
  const path =
    process.env.PERF_PAGE_WS === "1"
      ? `/api/pages/${pageId}/socket?notify=cursor`
      : "/api/sync/socket";
  const response = await runtime.dispatchFetch(`${origin}${path}`, {
    headers: { Origin: origin, Upgrade: "websocket", Cookie: peerCookie },
  });
  const socket = requireValue(response.webSocket);
  socket.accept();
  const cursors: number[] = [];
  const results: Result[] = [];
  const events: SyncEvent[] = [];
  socket.addEventListener("message", ({ data }) => {
    if (typeof data !== "string") throw new Error("PERF expected a WebSocket text frame");
    const message = v.parse(pageSocketMessageSchema, JSON.parse(data));
    if ("event" in message) cursors.push(message.event.cursor);
    if ("cursor" in message) cursors.push(message.cursor);
  });
  try {
    await Bun.sleep(120);
    const offset = metrics.length;
    for (const mutation of mutations) {
      const { event, sample } = await post(runtime, headers, mutation, 200);
      const saved = requireValue(event);
      if (saved.version !== mutation.baseVersion + 1) throw new Error("PERF wrong saved version");
      events.push(saved);
      results.push({
        operation: burst.kind,
        ms: sample.ms,
        http: [sample],
        client: [],
        worker: [],
      });
    }
    // Let the last partial batch and its instrumentation finish before measuring pull.
    await Bun.sleep(1600);
    requireValue(results.at(-1)).worker = metrics.slice(offset);
  } finally {
    socket.close(1000);
  }
  return {
    results,
    history: await verifyBurst(runtime, peerCookie, { events, cursors, checkpoint }),
  };
}

// Give each independent workload its own local rate-limit window and database.
async function withSession<T>(
  worker: string,
  profile: boolean,
  run: (runtime: Runtime, session: BurstSession, metrics: Metric[]) => Promise<T>,
) {
  const metrics: Metric[] = [];
  const runtime = await createRuntime(worker, profile, metrics, 0);
  try {
    const db = await runtime.getD1Database("DB");
    const { bundle, tokens, clearance, recoveryKey } = await seed(db, 2);
    const vaultId = requireValue(bundle.vaults[0]).id;
    const headers = {
      Cookie: `veylo_session=${requireValue(tokens[0])}; veylo_human=${clearance}`,
      Origin: origin,
      "Content-Type": "application/json",
      "X-Veylo-Request": "1",
    };
    const peerCookie = `veylo_session=${requireValue(tokens[1])}; veylo_human=${clearance}`;
    const key = itemKey(await unlock(bundle, recoveryKey), { vaultId, keyVersion: 1 });
    return await run(runtime, { headers, peerCookie, key, vaultId }, metrics);
  } finally {
    await runtime.dispose();
  }
}

async function measure(worker: string, profile: boolean) {
  const pushes = await withSession(worker, profile, async (runtime, { headers, vaultId }, metrics) => {
    const samples = Array.from({ length: profile ? 1 : 40 }, () => newMutation(vaultId));
    const results: Result[] = [];
    const scenarios = [
      { operation: "new", mutations: samples, status: 200 },
      { operation: "replay", mutations: samples, status: 200 },
      {
        operation: "conflict",
        mutations: samples.map((m) => newMutation(vaultId, m.item.id)),
        status: 409,
      },
      {
        operation: "offline100",
        mutations: Array.from({ length: 100 }, () => newMutation(vaultId)),
        status: 200,
      },
    ] as const;
    for (const { operation, mutations, status } of scenarios) {
      const offset = metrics.length;
      for (const mutation of mutations) {
        const { sample } = await post(runtime, headers, mutation, status);
        results.push({ operation, ms: sample.ms, http: [sample], client: [], worker: [] });
      }
      if (!profile) continue;
      await Bun.sleep(1600);
      requireValue(results.at(-1)).worker = metrics.slice(offset);
    }
    return results;
  });
  const results = [pushes];
  const storage = [];
  for (const operation of ["samePage100", "body100", "navigation100"] as const) {
    const measurement = await withSession(worker, profile, async (runtime, credentials, metrics) => {
      const db = await runtime.getD1Database("DB");
      const burst = await prepareBurst(runtime, credentials, operation);
      const before = await db.prepare("SELECT 1").run();
      const { history, results: samples } = await measurePageBurst(
        runtime,
        credentials,
        burst,
        metrics,
      );
      const after = await db.prepare("SELECT 1").run();
      if (operation !== "samePage100") {
        for (const { item } of history) await decryptItem(credentials.key, item);
      }
      results.push(samples);
      return {
        operation,
        databaseBytesBefore: before.meta.size_after,
        databaseBytesAfter: after.meta.size_after,
        ciphertextBytes: history.reduce(
          (bytes, { item }) => bytes + new TextEncoder().encode(JSON.stringify(item)).length,
          0,
        ),
      };
    });
    storage.push(measurement);
  }
  return { ...summary(results, profile), storage };
}

const worker = await buildWorker();
console.log(
  JSON.stringify(
    { timing: await measure(worker, false), profile: await measure(worker, true) },
    null,
    2,
  ),
);

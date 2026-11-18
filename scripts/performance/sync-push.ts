import {
  conflictSchema,
  eventSchema,
  pageSocketMessageSchema,
  pullSchema,
  requireValue,
  type Mutation,
} from "../../packages/shared/src/index";
import { encryptedItem } from "../../tests/fixtures/encrypted";
import { summary, type Result } from "./report";
import { buildWorker, createRuntime, origin, seed, type Metric } from "./runtime";

type Runtime = Awaited<ReturnType<typeof createRuntime>>;
type Status = 200 | 409;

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
  const item = status === 200 ? eventSchema.parse(data).item : conflictSchema.parse(data).item;
  if (item.id !== mutation.item.id) throw new Error("PERF push returned a different item");
  if (status === 200 && item.revisionId !== mutation.id)
    throw new Error("PERF wrong acknowledgement");
  return {
    status,
    route: "POST /api/sync",
    ms: performance.now() - start,
    bytes: new TextEncoder().encode(request + body).byteLength,
  };
}

async function measurePageBurst(
  runtime: Runtime,
  { headers, peerCookie }: { headers: Record<string, string>; peerCookie: string },
  vaultId: string,
  metrics: Metric[],
) {
  const pageId = crypto.randomUUID();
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
  const burstHeaders = { ...headers, "CF-Connecting-IP": "192.0.2.1" };
  socket.addEventListener("message", ({ data }) => {
    if (typeof data !== "string") throw new Error("PERF expected a WebSocket text frame");
    const message = pageSocketMessageSchema.parse(JSON.parse(data));
    if ("event" in message) cursors.push(message.event.cursor);
    if ("cursor" in message) cursors.push(message.cursor);
  });
  try {
    await Bun.sleep(120);
    const offset = metrics.length;
    for (let baseVersion = 0; baseVersion < 100; baseVersion++) {
      const mutation = { ...newMutation(vaultId, pageId), baseVersion };
      const request = await post(runtime, burstHeaders, mutation, 200);
      results.push({
        operation: "samePage100",
        ms: request.ms,
        http: [request],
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
  const latest = Math.max(...cursors);
  if (!Number.isFinite(latest)) throw new Error("PERF no WebSocket notification");
  const pulled = await runtime.dispatchFetch(`${origin}/api/sync?cursor=${latest - 100}`, {
    headers: { Cookie: peerCookie },
  });
  const { events, cursor } = pullSchema.parse(await pulled.json());
  if (
    cursor !== latest ||
    events.length !== 100 ||
    events.some((event, index) => event.item.id !== pageId || event.version !== index + 1)
  )
    throw new Error("PERF peer could not recover all versions in order after disconnect");
  return results;
}

async function measure(worker: string, profile: boolean) {
  const metrics: Metric[] = [];
  const runtime = await createRuntime(worker, profile, metrics, 0);
  try {
    const db = await runtime.getD1Database("DB");
    const { bundle, tokens, clearance } = await seed(db, 2);
    const vaultId = requireValue(bundle.vaults[0]).id;
    const headers = {
      Cookie: `veylo_session=${requireValue(tokens[0])}; veylo_human=${clearance}`,
      Origin: origin,
      "Content-Type": "application/json",
      "X-Veylo-Request": "1",
    };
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
        const request = await post(runtime, headers, mutation, status);
        results.push({ operation, ms: request.ms, http: [request], client: [], worker: [] });
      }
      if (!profile) continue;
      await Bun.sleep(1600);
      requireValue(results.at(-1)).worker = metrics.slice(offset);
    }
    const peerCookie = `veylo_session=${requireValue(tokens[1])}; veylo_human=${clearance}`;
    return summary(
      [results, await measurePageBurst(runtime, { headers, peerCookie }, vaultId, metrics)],
      profile,
    );
  } finally {
    await runtime.dispose();
  }
}

const worker = await buildWorker();
console.log(
  JSON.stringify(
    { timing: await measure(worker, false), profile: await measure(worker, true) },
    null,
    2,
  ),
);

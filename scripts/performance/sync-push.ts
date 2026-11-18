import {
  conflictSchema,
  eventSchema,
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
    ms: performance.now() - start,
    bytes: new TextEncoder().encode(request + body).byteLength,
  };
}

async function measure(worker: string, profile: boolean) {
  const metrics: Metric[] = [];
  const runtime = await createRuntime(worker, profile, metrics, 0);
  try {
    const db = await runtime.getD1Database("DB");
    const { bundle, tokens, clearance } = await seed(db, 1);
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
      await Bun.sleep(120);
      requireValue(results.at(-1)).worker = metrics.slice(offset);
    }
    return summary([results], profile);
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

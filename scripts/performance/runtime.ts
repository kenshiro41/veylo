import type { D1Database, D1PreparedStatement } from "@cloudflare/workers-types";
import { Miniflare } from "miniflare";
import { applyMigrations } from "../../tests/fixtures/d1-migrations";
import { createItem } from "../../packages/core/src/index";
import {
  generateRecoveryKey,
  setupVault,
  encryptItem,
  encryptAttachment,
  itemKey,
  decryptItem,
  decode,
} from "../../packages/crypto/src/index";
import { tokenHash } from "../../packages/auth/src/index";
import {
  encryptedItemSchema,
  requireValue,
  type EncryptedItem,
} from "../../packages/shared/src/index";
import * as v from "valibot";
import { workerRuntimeConfigSchema } from "../deploy-config";
import { humanCookie } from "../../tests/fixtures/human";

export const origin = "http://localhost:4318";
const secret = "local-performance-test-only";
export const password = "Synthetic benchmark vault password";
const metricSchema = v.union([
  v.object({
    performance: v.picklist([
      "rateLimit",
      "doFetch",
      "r2Read",
      "r2Write",
      "r2Delete",
      "wsConnection",
      "wsReceived",
      "wsSent",
      "wsDelivery",
      "wsClosed",
    ]),
    bytes: v.optional(v.pipe(v.number(), v.finite())),
  }),
  v.object({
    performance: v.literal("d1"),
    query: v.string(),
    ms: v.nullable(v.pipe(v.number(), v.finite())),
    sqlMs: v.pipe(v.number(), v.finite()),
    rowsRead: v.pipe(v.number(), v.finite()),
    rowsWritten: v.pipe(v.number(), v.finite()),
  }),
  v.object({ performance: v.literal("d1Batch"), ms: v.pipe(v.number(), v.finite()), statements: v.pipe(v.number(), v.finite()) }),
  v.object({
    performance: v.literal("plan"),
    query: v.string(),
    steps: v.array(v.object({ method: v.string(), index: v.optional(v.string()) })),
  }),
  v.object({
    performance: v.literal("invocation"),
    durableObject: v.boolean(),
    failed: v.boolean(),
    cpuMs: v.pipe(v.number(), v.finite()),
    wallMs: v.pipe(v.number(), v.finite()),
  }),
]);
export type Metric = v.InferOutput<typeof metricSchema>;

export async function buildWorker() {
  const build = await Bun.build({
    entrypoints: [new URL("./worker.ts", import.meta.url).pathname],
    target: "browser",
    format: "esm",
  });
  if (!build.success) throw new Error("Performance Worker bundle failed");
  return requireValue(build.outputs[0]).text();
}

export async function createRuntime(
  worker: string,
  details: boolean,
  metrics: Metric[],
  port = 4318,
) {
  const config = v.parse(
    workerRuntimeConfigSchema,
    Bun.JSONC.parse(await Bun.file("apps/web/wrangler.dev.jsonc").text()),
  );
  const main = {
    config: {
      name: "performance",
      compatibilityDate: config.compatibility_date,
      compatibilityFlags: config.compatibility_flags,
      manifest: {
        mainModule: "worker.js",
        modules: { "worker.js": { type: "esm" as const, contents: worker } },
      },
      exports: { PageRoom: { type: "durable-object" as const, storage: "sqlite" as const } },
      assets: {
        directory: "apps/web/dist/client",
        hasUserWorker: true,
        notFoundHandling: "single-page-application" as const,
        runWorkerFirst: ["/api/*"],
      },
      ...(details ? { tailConsumers: [{ worker: "performance-tail" }] } : {}),
      env: {
        APP_ORIGIN: { type: "json" as const, value: origin },
        RP_ID: { type: "json" as const, value: "localhost" },
        TURNSTILE_SITE_KEY: { type: "json" as const, value: "unused-local-site-key" },
        TURNSTILE_SECRET_KEY: { type: "json" as const, value: secret },
        PERF_DETAILS: { type: "json" as const, value: details },
        DB: { type: "d1" as const, id: "performance" },
        FILES: { type: "r2" as const, name: "performance" },
        PAGES: { type: "durable-object" as const, worker: "performance", exportName: "PageRoom" },
        ...Object.fromEntries(
          config.ratelimits.map((binding) => [
            binding.name,
            {
              type: "rate-limit" as const,
              namespace: binding.namespace_id,
              simple: binding.simple,
            },
          ]),
        ),
      },
    },
  };
  const tail = `import { tail } from "./worker.js"; export default { tail };`;
  return new Miniflare({
    host: "127.0.0.1",
    port,
    handleStructuredLogs(log) {
      if (!log.message.startsWith('{"performance":')) return;
      const parsed = v.safeParse(metricSchema, JSON.parse(log.message));
      if (parsed.success) metrics.push(parsed.output);
    },
    workers: [
      main,
      {
        config: {
          name: "performance-tail",
          compatibilityDate: config.compatibility_date,
          manifest: {
            mainModule: "tail.js",
            modules: {
              "tail.js": { type: "esm", contents: tail },
              "worker.js": { type: "esm", contents: worker },
            },
          },
        },
      },
    ],
  });
}

async function seedSessions(db: D1Database, userId: string, devices: number, now: number) {
  const tokens: string[] = [];
  for (let index = 0; index < devices; index++) {
    const deviceId = crypto.randomUUID();
    const token = crypto.randomUUID();
    await db.batch([
      db
        .prepare(
          "INSERT INTO devices (id, user_id, token_hash, name, status, created_at, last_seen_at) VALUES (?, ?, ?, 'performance', 'approved', ?, ?)",
        )
        .bind(deviceId, userId, deviceId, now, now),
      db
        .prepare(
          "INSERT INTO sessions (id, user_id, device_id, expires_at, reauth_at, created_at) VALUES (?, ?, ?, ?, ?, ?)",
        )
        .bind(await tokenHash(token), userId, deviceId, now + 3_600_000, now, now),
    ]);
    tokens.push(token);
  }
  const clearance = (await humanCookie(secret, false)).slice("veylo_human=".length);
  return { tokens, clearance };
}

function fixturePage(
  mode: "initial" | "history" | "delta" | "reconnect",
  pages: ReturnType<typeof createItem>[],
  index: number,
) {
  if (mode === "initial") return pages[index] ?? createItem();
  return requireValue(pages[mode === "history" ? 0 : 1]);
}

export function seedRevision(db: D1Database, userId: string, item: EncryptedItem, version: number) {
  return db
    .prepare(
      `INSERT INTO sync_events
       (user_id, vault_id, mutation_id, item_id, version, ciphertext, workspace_id, navigation_changed)
       VALUES (?, ?, ?, ?, ?, ?, (SELECT id FROM vaults WHERE id = ? AND kind = 'workspace'), ?)`,
    )
    .bind(
      userId,
      item.vaultId,
      item.revisionId,
      item.id,
      version,
      JSON.stringify(item),
      item.vaultId,
      Number(version === 1 || !item.navigation),
    );
}

export async function seed(
  db: D1Database,
  devices: number,
  migrations?: URL,
  blocks: unknown[] = [],
) {
  await applyMigrations(db, migrations);
  const recoveryKey = generateRecoveryKey();
  const { bundle, keys, vakBytes } = await setupVault(recoveryKey);
  vakBytes.fill(0);
  const vault = requireValue(bundle.vaults[0]);
  const key = itemKey(keys, { vaultId: vault.id, keyVersion: vault.keyVersion });
  keys.clear();
  const now = Date.now();
  await db.batch([
    db
      .prepare("INSERT INTO users (id, bundle, created_at) VALUES (?, ?, ?)")
      .bind(bundle.id, JSON.stringify(bundle), now),
    db
      .prepare(
        "INSERT INTO vaults (id, user_id, kind, key_version, updated_at) VALUES (?, ?, 'notes', 1, ?)",
      )
      .bind(vault.id, bundle.id, now),
  ]);
  const authentication = await seedSessions(db, bundle.id, devices, now);
  const pages = [createItem(), createItem()];
  async function insert(count: number, mode: "initial" | "history" | "delta" | "reconnect") {
    const newPages = mode === "initial";
    const statements: D1PreparedStatement[] = [];
    const previous = newPages ? 0 : await latestVersion(fixturePage(mode, pages, 0).id);
    for (let index = 0; index < count; index++) {
      const page = fixturePage(mode, pages, index);
      const position = newPages ? index : mode === "history" ? 0 : 1;
      const title = position === 0 ? "Performance note" : `Performance note ${position + 1}`;
      const item = await encryptItem(key, vault.id, 1, page.id, {
        ...page,
        order: position,
        blocks: position === 0 ? blocks : page.blocks,
        title: mode === "reconnect" ? "Reconnected note" : title,
      });
      statements.push(seedRevision(db, bundle.id, item, newPages ? 1 : previous + index + 1));
      if (statements.length === 100) await db.batch(statements.splice(0));
    }
    if (statements.length) await db.batch(statements);
  }
  async function latestValue() {
    const ciphertext = await db
      .prepare("SELECT ciphertext FROM sync_events WHERE item_id = ? ORDER BY version DESC LIMIT 1")
      .bind(requireValue(pages[0]).id)
      .first<string>("ciphertext");
    return decryptItem(key, v.parse(encryptedItemSchema, JSON.parse(requireValue(ciphertext))));
  }
  async function updateBytes() {
    const value = await latestValue();
    const crdtFieldsSchema = v.object({ crdt: v.optional(v.object({ state: v.string() })) });
    const { crdt } = v.parse(
      v.pipe(
        v.custom<v.InferInput<typeof crdtFieldsSchema>>(
          (input) => input !== null && typeof input === "object" && !Array.isArray(input),
        ),
        crdtFieldsSchema,
      ),
      value,
    );
    return crdt ? decode(crdt.state).byteLength : 0;
  }
  async function latestVersion(id: string) {
    const row = await db
      .prepare("SELECT version FROM sync_events WHERE item_id = ? ORDER BY version DESC LIMIT 1")
      .bind(id)
      .first<number>("version");
    return requireValue(row);
  }
  return {
    bundle,
    recoveryKey,
    ...authentication,
    insert,
    updateBytes,
    attachment: (bytes: Uint8Array) => encryptAttachment(key, vault.id, vault.keyVersion, bytes),
    containsText: async (text: string) =>
      JSON.stringify(
        v.parse(v.object({ blocks: v.array(v.unknown()) }), await latestValue()).blocks,
      ).includes(`"text":"${text}"`),
    hotVersion: () => latestVersion(requireValue(pages[0]).id),
    hotPageId: requireValue(pages[0]).id,
  };
}

import * as v from "valibot";
import { deploymentSettings } from "../apps/web/deployment-settings.ts";
import { type D1Database } from "@cloudflare/workers-types";
import { requireValue } from "../tests/fixtures/required";
import { pageSocketMessageSchema } from "../packages/shared/src/index";
import { afterAll, beforeAll, expect } from "bun:test";
import { Miniflare } from "miniflare";
import { tokenHash } from "../packages/auth/src/index";
import { database } from "../packages/db/src/index";
import { passkeys } from "../packages/db/src/schema";
import legacy from "../tests/fixtures/legacy-backup.json";
import { humanCookie } from "../tests/fixtures/human";
export const origin = "https://vault.example.org";
export const pageId = crypto.randomUUID();
export const ownerCredentialId = "d29ya2VyLXJ1bnRpbWUtb3duZXI";
export let runtime: Miniflare | undefined;
export let db: D1Database;
export let peerDevice: string;
export const runtimeLogs: string[] = [];
const beforeAllFixture1 = async (entrypoint: URL) => {
  const config = deploymentSettings(true);
  const build = await Bun.build({
    entrypoints: [entrypoint.pathname],
    target: "browser",
    format: "esm",
    define:
      process.env.DEV === "true" && process.env.MODE === "pq-review"
        ? { "import.meta.env": JSON.stringify({ DEV: true, MODE: "pq-review" }) }
        : undefined,
  });
  if (!build.success) throw new AggregateError(build.logs, "Worker bundle failed");
  runtime = new Miniflare({
    handleStructuredLogs: (log) => runtimeLogs.push(log.message),
    workers: [
      {
        config: {
          name: "veylo-runtime-test",
          compatibilityDate: config.compatibilityDate,
          compatibilityFlags: config.compatibilityFlags,
          limits: { subrequests: 50 },
          manifest: {
            mainModule: "worker.js",
            modules: { "worker.js": { type: "esm", contents: await build.outputs[0].text() } },
          },
          exports: { PageRoom: { type: "durable-object", storage: "sqlite" } },
          env: {
            APP_ORIGIN: { type: "json", value: origin },
            WORKSPACE_DEPARTURE_REVIEW: { type: "json", value: "1" },
            WORKSPACE_KEY_DISTRIBUTION: { type: "json", value: "review" },
            RECOVERY_MANAGEMENT: { type: "json", value: "review" },
            RP_ID: { type: "json", value: new URL(origin).hostname },
            TURNSTILE_SITE_KEY: { type: "json", value: "0x4runtime-test" },
            TURNSTILE_SECRET_KEY: { type: "json", value: "runtime-test-secret" },
            DB: { type: "d1", id: "runtime-test" },
            FILES: { type: "r2", name: "runtime-test" },
            PAGES: { type: "durable-object", worker: "veylo-runtime-test", exportName: "PageRoom" },
            ...Object.fromEntries(
              config.rateLimits.map((binding) => [
                binding.name,
                {
                  type: "rate-limit" as const,
                  namespace: binding.namespace,
                  simple: binding.simple,
                },
              ]),
            ),
          },
        },
      },
    ],
  });
  db = await requireValue(runtime).getD1Database("DB");
  await applyMigrations(db);
  await seedOwnerAndPeer();
};
const afterAllFixture2 = async () => {
  await runtime?.dispose();
};
export async function request(
  path: string,
  init: { method?: string; body?: string; headers?: Record<string, string> } = {},
  verified = true,
) {
  return requireValue(runtime).dispatchFetch(`${origin}/api${path}`, {
    ...init,
    headers: {
      Origin: origin,
      "Content-Type": "application/json",
      "X-Veylo-Request": "1",
      ...init.headers,
      Cookie: `${init.headers?.Cookie ?? "__Host-veylo_session=owner-token"}; ${verified ? await humanCookie("runtime-test-secret") : ""}`,
    },
  });
}
export async function connect(token: string, path = "/sync/socket") {
  const response = await request(path, {
    headers: { Upgrade: "websocket", Cookie: `__Host-veylo_session=${token}` },
  });
  expect(response.status).toBe(101);
  expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
  const socket = requireValue(response.webSocket);
  socket.accept();
  return socket;
}
export function eventMessage(message: string) {
  const parsed = v.parse(pageSocketMessageSchema, JSON.parse(message));
  if (parsed.type !== "ack" && parsed.type !== "event") throw new Error("Expected a sync event");
  return parsed.event;
}
export function errorMessage(message: string) {
  const parsed = v.parse(pageSocketMessageSchema, JSON.parse(message));
  if (parsed.type !== "error") throw new Error("Expected a sync error");
  return parsed;
}
export function receive(socket: Awaited<ReturnType<typeof connect>>, type: string) {
  return new Promise<string>((resolve) => {
    const listener = (event: { data: unknown }) => {
      const data = String(event.data);
      if (
        (data === "pong" ? "pong" : v.parse(pageSocketMessageSchema, JSON.parse(data)).type) !== type
      )
        return;
      socket.removeEventListener("message", listener);
      resolve(data);
    };
    socket.addEventListener("message", listener);
  });
}
export function registerFixtureHooks(
  entrypoint = new URL("../apps/api/src/index.ts", import.meta.url),
) {
  beforeAll(() => beforeAllFixture1(entrypoint), 30000);
  afterAll(afterAllFixture2);
}

async function seedOwnerAndPeer() {
  const now = Date.now();
  await db.batch([
    db
      .prepare("INSERT INTO users (id, bundle, created_at) VALUES (?, ?, ?)")
      .bind(legacy.bundle.id, JSON.stringify(legacy.bundle), now),
    db
      .prepare(
        "INSERT INTO vaults (id, user_id, kind, key_version, updated_at) VALUES (?, ?, 'notes', 1, ?)",
      )
      .bind(legacy.bundle.vaults[0].id, legacy.bundle.id, now),
  ]);
  // A registered P-256 COSE public key for the authenticated account.
  // These challenge tests never sign with its private key.
  await database(db).insert(passkeys).values({
    id: ownerCredentialId,
    userId: legacy.bundle.id,
    publicKey:
      "pQECAyYgASFYIIDp-hGl-FUg35tK8JNvm2kmu0x3qyRerBRP6MqM7sUDIlggclvQHSqayvqvXXQbXQdehTAJxscWXbr06V-6EEITPzQ",
    counter: 0,
    transports: ["internal"],
    createdAt: now,
  });
  for (const token of ["owner-token", "peer-token"]) {
    const deviceId = crypto.randomUUID();
    peerDevice = deviceId;
    await db.batch([
      db
        .prepare(
          "INSERT INTO devices (id, user_id, token_hash, name, status, created_at, last_seen_at) VALUES (?, ?, ?, 'runtime-test', 'approved', ?, ?)",
        )
        .bind(deviceId, legacy.bundle.id, deviceId, Date.now(), Date.now()),
      db
        .prepare(
          "INSERT INTO sessions (id, user_id, device_id, expires_at, reauth_at, created_at) VALUES (?, ?, ?, ?, ?, ?)",
        )
        .bind(
          await tokenHash(token),
          legacy.bundle.id,
          deviceId,
          Date.now() + 600000,
          Date.now(),
          Date.now(),
        ),
    ]);
  }
}
import { applyMigrations } from "../tests/fixtures/d1-migrations";

export function nextClose(socket: Awaited<ReturnType<typeof connect>>) {
  return new Promise<{ code: number; reason: string }>((resolve) => {
    socket.addEventListener(
      "close",
      (event: { code?: number; reason?: string }) => {
        resolve({ code: event.code ?? 1000, reason: event.reason ?? "" });
      },
      { once: true },
    );
  });
}

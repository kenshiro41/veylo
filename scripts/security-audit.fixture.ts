import { type Request as WorkerRequest, type D1Database } from "@cloudflare/workers-types";
import { requireValue } from "../tests/fixtures/required";
import { afterAll, beforeAll, expect } from "bun:test";
import { Miniflare } from "miniflare";
import { app, type Env } from "../apps/api/src/index";
import { PageRoom } from "../apps/api/src/page-room";
import { D1AccountRepository } from "../packages/db/src/index";
import { randomToken, tokenHash } from "../packages/auth/src/index";
import { encode, decode, encryptAttachment } from "../packages/crypto/src/index";
import { keyBundleSchema } from "../packages/shared/src/index";
import legacy from "../tests/fixtures/legacy-backup.json";
import { humanCookie } from "../tests/fixtures/human"; // Unfixed findings remain characterizations; SA-01 asserts rejection without persisted effects.
export const origin = "https://audit.example.org";
let runtime: Miniflare | undefined;
export let db: D1Database;
export let accounts: D1AccountRepository;
export let env: Env;
export let bucket: Awaited<ReturnType<Miniflare["getR2Bucket"]>>;
const beforeAllFixture1 = async () => {
  runtime = new Miniflare({
    workers: [
      {
        config: {
          name: "security-audit",
          compatibilityDate: "2026-11-10",
          manifest: {
            mainModule: "worker.js",
            modules: {
              "worker.js": {
                type: "esm",
                contents: "export default { fetch() { return new Response(null); } }",
              },
            },
          },
          env: {
            DB: { type: "d1", id: "security-audit" },
            FILES: { type: "r2", name: "security-audit" },
          },
        },
      },
    ],
  });
  db = await requireValue(runtime).getD1Database("DB");
  accounts = new D1AccountRepository(db);
  for (const name of ["0000_young_marrow.sql", "0001_atomic_events.sql", "0002_workspaces.sql"]) {
    const migration = await Bun.file(
      new URL(`../packages/db/migrations/${name}`, import.meta.url),
    ).text();
    for (const candidateSql of migration
      .split("--> statement-breakpoint")
      .filter((candidateSql2) => candidateSql2.trim()))
      await db.prepare(candidateSql).run();
  }
  bucket = await requireValue(runtime).getR2Bucket("FILES");
  env = {
    DB: db,
    FILES: bucket,
    APP_ORIGIN: origin,
    RP_ID: new URL(origin).hostname,
    TURNSTILE_SITE_KEY: "0x4audit-site-key",
    TURNSTILE_SECRET_KEY: "audit-only-secret",
    RATE_LIMITER: { limit: async () => ({ success: true }) },
    AUTH_LIMITER: { limit: async () => ({ success: true }) },
    PAGES: {
      idFromName() {
        throw new Error("Uninitialized");
      },
      get() {
        throw new Error("Uninitialized");
      },
    },
  }; // Only the binding transport is local; notification authorization uses the real PageRoom.
  env.PAGES = {
    idFromName: (name: string) => name,
    get: (name: string) => ({
      fetch: async (candidateRequest: WorkerRequest) => {
        const room = new PageRoom(
          {
            acceptWebSocket() {},
            id: { equals: (other: string) => name === other },
            getWebSockets: () => [],
          },
          env,
        );
        const response = await room.fetch(candidateRequest);
        const body = response.body ? await response.arrayBuffer() : null;
        const headers = new Headers();
        response.headers.forEach((value, key) => headers.append(key, value));
        return new Response(body, { status: response.status, headers });
      },
    }),
  };
};
const afterAllFixture2 = async () => {
  await runtime?.dispose();
};
export async function register(publicKey = "AAAA", credentialId = randomToken()) {
  const bundle = keyBundleSchema.parse({
    ...legacy.bundle,
    id: crypto.randomUUID(),
    vaults: [{ ...legacy.bundle.vaults[0], id: crypto.randomUUID() }],
  });
  const token = randomToken();
  const deviceToken = randomToken();
  const deviceId = crypto.randomUUID();
  await accounts.register({
    bundle,
    deviceId,
    deviceHash: await tokenHash(deviceToken),
    name: "audit",
    sessionHash: await tokenHash(token),
    expiresAt: Date.now() + 600000,
    credential: { id: credentialId, publicKey, counter: 0, transports: [] },
  });
  return { bundle, token, deviceToken, deviceId, credentialId };
}
export async function addDevice(userId: string, status: "approved" | "pending") {
  const id = crypto.randomUUID();
  await accounts.addDevice({
    id,
    userId,
    tokenHash: randomToken(),
    name: "audit",
    status,
    createdAt: Date.now(),
    lastSeenAt: Date.now(),
  });
  return id;
}
export async function request(
  path: string,
  token: string,
  body: unknown,
  ...[cookies = "", method = "POST"]: [cookies?: string, method?: string]
) {
  const serialized = JSON.stringify(body);
  return new Request(`${origin}/api${path}`, {
    method,
    headers: {
      Origin: origin,
      "X-Veylo-Request": "1",
      "Content-Type": "application/json",
      "Content-Length": String(new TextEncoder().encode(serialized).length),
      Cookie: `__Host-veylo_session=${token}; ${await humanCookie(env.TURNSTILE_SECRET_KEY)}; ${cookies}`,
    },
    body: serialized,
  });
}
export async function candidateHoldBody(candidateRequest2: Request) {
  const reading = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const text = candidateRequest2.text.bind(candidateRequest2);
  candidateRequest2.text = async () => {
    reading.resolve();
    await resume.promise;
    return text();
  };
  const response = Promise.resolve(app.fetch(candidateRequest2, env));
  await Promise.race([
    reading.promise,
    response.then((result) => {
      throw new Error(`Request ended before body gate: ${result.status}`);
    }),
  ]);
  return { response, resume: () => resume.resolve() };
}
type User = Awaited<ReturnType<typeof register>>;
export async function loseAccess(user: User, loss: string) {
  if (loss === "revoke") {
    expect(await accounts.changeDevice(user.bundle.id, user.deviceId, "revoke")).toBe(true);
    return;
  }
  if (loss === "logout-all") {
    await accounts.removeSessions(user.bundle.id);
    return;
  }
  const column = loss === "reauth" ? "reauth_at" : "expires_at";
  await db
    .prepare(`UPDATE sessions SET ${column} = ? WHERE id = ?`)
    .bind(Date.now() - 600000, await tokenHash(user.token))
    .run();
}
export async function pendingWrite(user: Awaited<ReturnType<typeof register>>, target: string) {
  if (target === "keys")
    return { path: "/keys", method: "POST", body: { bundle: user.bundle, baseVersion: 1 } };
  const access = {
    vaultId: user.bundle.vaults[0].id,
    keyVersion: 1,
    wrappedKey: user.bundle.vaults[0].master,
  };
  if (target === "workspace") {
    const id = crypto.randomUUID();
    return {
      path: "/workspaces",
      method: "POST",
      body: { id, ownerId: user.bundle.id, access, metadata: access.wrappedKey },
    };
  }
  const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, [
    "encrypt",
    "decrypt",
  ]);
  const asset = await encryptAttachment(key, access.vaultId, 1, new Uint8Array([1]));
  return { path: `/files/${asset.id}`, method: "PUT", body: asset };
}
function derInteger(bytes: Uint8Array) {
  let offset = 0;
  while (offset < bytes.length - 1 && bytes[offset] === 0) offset++;
  const value = [...bytes.subarray(offset)];
  if (value[0] & 128) value.unshift(0);
  return [2, value.length, ...value];
}
export async function signedAssertion(
  pair: CryptoKeyPair,
  id: string,
  challenge: string,
  {
    userHandle,
    details = {},
  }: {
    userHandle: string | undefined;
    details?: { origin?: string; rpId?: string; flags?: number; counter?: number };
  },
) {
  const encoder = new TextEncoder();
  const client = encoder.encode(
    JSON.stringify({
      type: "webauthn.get",
      challenge,
      origin: details.origin ?? origin,
      crossOrigin: false,
    }),
  );
  const rpHash = new Uint8Array(
    await crypto.subtle.digest("SHA-256", encoder.encode(details.rpId ?? env.RP_ID)),
  );
  const auth = new Uint8Array([...rpHash, details.flags ?? 5, 0, 0, 0, details.counter ?? 1]);
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", client));
  const raw = new Uint8Array(
    await crypto.subtle.sign(
      { name: "ECDSA", hash: "SHA-256" },
      pair.privateKey,
      new Uint8Array([...auth, ...hash]),
    ),
  );
  const signature = [...derInteger(raw.subarray(0, 32)), ...derInteger(raw.subarray(32))];
  return {
    id,
    rawId: id,
    type: "public-key",
    clientExtensionResults: {},
    response: {
      clientDataJSON: encode(client),
      authenticatorData: encode(auth),
      signature: encode(new Uint8Array([48, signature.length, ...signature])),
      userHandle,
    },
  };
}
export async function authenticator() {
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
    "sign",
    "verify",
  ]);
  const jwk = await crypto.subtle.exportKey("jwk", pair.publicKey);
  const cose = new Uint8Array([
    165,
    1,
    2,
    3,
    38,
    32,
    1,
    33,
    88,
    32,
    ...decode(requireValue(jwk.x)),
    34,
    88,
    32,
    ...decode(requireValue(jwk.y)),
  ]);
  const user = await register(encode(cose));
  return { pair, user };
}
export async function workspaceState(id: string) {
  const rows = await db.batch(
    ["vaults", "workspaces", "workspace_members", "workspace_invitations"].map((table) =>
      db
        .prepare(
          `SELECT * FROM ${table} WHERE ${table.startsWith("workspace_") ? "workspace_id" : "id"} = ? ORDER BY id`,
        )
        .bind(id),
    ),
  );
  return rows.map((row) => row.results);
}
export async function workspaceChange(user: User, target: string) {
  const owner = target === "join" ? await register() : user;
  const vault = owner.bundle.vaults[0];
  const access = { vaultId: vault.id, keyVersion: 1, wrappedKey: vault.master };
  const workspace = {
    id: crypto.randomUUID(),
    ownerId: owner.bundle.id,
    access,
    metadata: vault.master,
  };
  await accounts.createWorkspace(owner.bundle.id, workspace);
  const id = crypto.randomUUID();
  const token = randomToken();
  await accounts.addInvitation({
    id,
    workspaceId: workspace.id,
    tokenHash: await tokenHash(token),
    encryptedKey: vault.master,
    expiresAt: Date.now() + 600000,
  });
  if (target === "join")
    return {
      workspace,
      path: "/workspaces/join",
      method: "POST",
      body: { id, token, access: { ...access, vaultId: user.bundle.vaults[0].id } },
    };
  if (target === "invite")
    return {
      workspace,
      path: `/workspaces/${workspace.id}/invitations`,
      method: "POST",
      body: { id: crypto.randomUUID(), token, encryptedKey: vault.master },
    };
  if (target === "stop")
    return {
      workspace,
      path: `/workspaces/${workspace.id}/stop-sharing`,
      method: "POST",
      body: { access, metadata: vault.recovery, baseVersion: 1 },
    };
  return {
    workspace,
    path: `/workspaces/${workspace.id}`,
    method: "PUT",
    body: { metadata: vault.recovery },
  };
}
export function registerFixtureHooks() {
  beforeAll(beforeAllFixture1);
  afterAll(afterAllFixture2);
}

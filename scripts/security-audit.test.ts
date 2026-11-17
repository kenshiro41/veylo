import type {
  D1Database,
  DurableObjectState,
  R2Bucket,
  WebSocket,
} from "@cloudflare/workers-types";
import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { Miniflare } from "miniflare";
import { app, type Env } from "../apps/api/src/index";
import { PageRoom } from "../apps/api/src/page-room";
import { D1AccountRepository, D1ItemRepository } from "../packages/db/src/index";
import { randomToken, tokenHash } from "../packages/auth/src/index";
import {
  encode,
  decode,
  encryptItem,
  decryptItem,
  encryptAttachment,
} from "../packages/crypto/src/index";
import { keyBundleSchema, pullSchema, pageSocketMessageSchema } from "../packages/shared/src/index";
import legacy from "../tests/fixtures/legacy-backup.json";
import { encryptedItem } from "../tests/fixtures/encrypted";
import { humanCookie } from "../tests/fixtures/human";

// Unfixed findings remain characterizations; SA-01 asserts rejection without persisted effects.
const origin = "https://audit.example.org";
let runtime: Miniflare;
let db: D1Database;
let accounts: D1AccountRepository;
let env: Env;

beforeAll(async () => {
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
  db = (await runtime.getD1Database("DB")) as unknown as D1Database;
  accounts = new D1AccountRepository(db);
  for (const name of ["0000_young_marrow.sql", "0001_atomic_events.sql", "0002_workspaces.sql"]) {
    const migration = await Bun.file(
      new URL(`../packages/db/migrations/${name}`, import.meta.url),
    ).text();
    for (const sql of migration.split("--> statement-breakpoint").filter((sql) => sql.trim()))
      await db.prepare(sql).run();
  }
  env = {
    DB: db,
    FILES: (await runtime.getR2Bucket("FILES")) as unknown as R2Bucket,
    APP_ORIGIN: origin,
    RP_ID: new URL(origin).hostname,
    TURNSTILE_SITE_KEY: "0x4audit-site-key",
    TURNSTILE_SECRET_KEY: "audit-only-secret",
    RATE_LIMITER: { limit: async () => ({ success: true }) },
    AUTH_LIMITER: { limit: async () => ({ success: true }) },
  } as unknown as Env;
  // Only the binding transport is local; notification authorization uses the real PageRoom.
  env.PAGES = {
    idFromName: (name: string) => name,
    get: (name: string) => ({
      fetch: (request: Request) =>
        new PageRoom(
          {
            id: { equals: (other: string) => name === other },
            getWebSockets: () => [],
          } as unknown as DurableObjectState,
          env,
        ).fetch(request),
    }),
  } as unknown as Env["PAGES"];
});
afterAll(async () => {
  await runtime?.dispose();
});

async function register(publicKey = "AAAA", credentialId = randomToken()) {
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
async function addDevice(userId: string, status: "approved" | "pending") {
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
async function request(path: string, token: string, body: unknown, cookies = "", method = "POST") {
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
async function holdBody(request: Request) {
  const reading = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const text = request.text.bind(request);
  request.text = async () => {
    reading.resolve();
    await resume.promise;
    return text();
  };
  const response = Promise.resolve(app.fetch(request, env));
  await Promise.race([
    reading.promise,
    response.then((result) => {
      throw new Error(`Request ended before body gate: ${result.status}`);
    }),
  ]);
  return { response, resume: () => resume.resolve() };
}

type User = Awaited<ReturnType<typeof register>>;
async function loseAccess(user: User, loss: string) {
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

test.each(["revoke", "logout-all", "expire", "reauth"])(
  "SA-01: device approval rejects %s at persistence",
  async (loss) => {
    const user = await register();
    await addDevice(user.bundle.id, "approved");
    const pending = await addDevice(user.bundle.id, "pending");
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const gate = spyOn(D1AccountRepository.prototype, "changeDevice");
    const changeDevice = gate.getMockImplementation();
    if (!changeDevice) throw new Error("Missing device implementation");
    // Schedule the race at the persistence boundary; execute every real authorization query.
    gate.mockImplementation(async function (this: D1AccountRepository, userId, id, action) {
      if (id === pending && action === "approve") {
        entered.resolve();
        await resume.promise;
      }
      return changeDevice.call(this, userId, id, action);
    });
    const response = app.request(
      await request(`/devices/${pending}/approve`, user.token, {}),
      undefined,
      env,
    );
    await entered.promise;
    try {
      await loseAccess(user, loss);
    } finally {
      resume.resolve();
      await response;
      gate.mockRestore();
    }
    expect((await response).status).toBe(loss === "reauth" ? 403 : 401);
    expect(
      (await accounts.listDevices(user.bundle.id)).find((device) => device.id === pending)?.status,
    ).toBe("pending");
    expect(
      (
        await app.request(
          await request(`/devices/${pending}/approve`, user.token, {}),
          undefined,
          env,
        )
      ).status,
    ).toBe(loss === "reauth" ? 403 : 401);
  },
);

test.each(["revoke", "logout-all", "expire"])(
  "SA-01: HTTP sync rejects %s without item or history",
  async (loss) => {
    const user = await register();
    await addDevice(user.bundle.id, "approved");
    const item = encryptedItem({ vaultId: user.bundle.vaults[0].id });
    const held = await holdBody(
      await request("/sync", user.token, { id: item.revisionId, baseVersion: 0, item }),
    );
    try {
      await loseAccess(user, loss);
    } finally {
      held.resume();
    }
    expect((await held.response).status).toBe(401);
    const saved = await db
      .prepare("SELECT ciphertext FROM items WHERE id = ?")
      .bind(item.id)
      .first<string>("ciphertext");
    expect(saved).toBeNull();
    expect(
      await db
        .prepare("SELECT count(*) AS n FROM sync_events WHERE mutation_id = ?")
        .bind(item.revisionId)
        .first("n"),
    ).toBe(0);
  },
);

async function pendingWrite(user: Awaited<ReturnType<typeof register>>, target: string) {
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

test.each(
  ["keys", "file", "workspace"].flatMap((target) =>
    ["revoke", "logout-all", "expire"].map((loss) => ({ target, loss })),
  ),
)("SA-01: $target rejects $loss during body reading", async ({ target, loss }) => {
  const user = await register();
  await addDevice(user.bundle.id, "approved");
  const write = await pendingWrite(user, target);
  const held = await holdBody(await request(write.path, user.token, write.body, "", write.method));
  try {
    if (loss === "revoke")
      expect(await accounts.changeDevice(user.bundle.id, user.deviceId, "revoke")).toBe(true);
    else if (loss === "logout-all") await accounts.removeSessions(user.bundle.id);
    else
      await db
        .prepare("UPDATE sessions SET expires_at = ? WHERE id = ?")
        .bind(Date.now() - 1, await tokenHash(user.token))
        .run();
    expect(await accounts.session(await tokenHash(user.token))).toBeUndefined();
  } finally {
    held.resume();
  }
  expect((await held.response).status).toBe(401);
  if (target === "keys") expect((await accounts.account(user.bundle.id))?.bundleVersion).toBe(1);
  else if (target === "file") {
    const saved = await accounts.attachment(write.path.slice("/files/".length));
    expect(saved).toBeUndefined();
    expect((await env.FILES.list({ prefix: `${user.bundle.id}/` })).objects).toHaveLength(0);
  } else
    expect(
      (await accounts.listWorkspaces(user.bundle.id)).filter(
        (w) => w.id !== user.bundle.vaults[0].id,
      ),
    ).toHaveLength(0);
  expect(
    (
      await app.request(
        await request(write.path, user.token, write.body, "", write.method),
        undefined,
        env,
      )
    ).status,
  ).toBe(401);
});

test("SA-02: an approved workspace member can persist an invalid GCM event before a valid repair", async () => {
  const owner = await register();
  const member = await register();
  const workspaceId = crypto.randomUUID();
  const access = {
    vaultId: owner.bundle.vaults[0].id,
    keyVersion: 1,
    wrappedKey: owner.bundle.vaults[0].master,
  };
  await accounts.createWorkspace(owner.bundle.id, {
    id: workspaceId,
    ownerId: owner.bundle.id,
    metadata: null,
    access,
  });
  const invitationId = crypto.randomUUID();
  await accounts.addInvitation({
    id: invitationId,
    workspaceId,
    tokenHash: "audit-token-hash",
    encryptedKey: access.wrappedKey,
    expiresAt: Date.now() + 60000,
  });
  expect(
    await accounts.joinWorkspace(member.bundle.id, invitationId, "audit-token-hash", {
      ...access,
      vaultId: member.bundle.vaults[0].id,
    }),
  ).toBe(true);
  const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, [
    "encrypt",
    "decrypt",
  ]);
  const valid = await encryptItem(key, workspaceId, 1, crypto.randomUUID(), {
    audit: "valid repair",
  });
  const forged = { ...valid, revisionId: crypto.randomUUID() };
  const push = (item: typeof valid, baseVersion: number) =>
    request("/sync", member.token, { id: item.revisionId, baseVersion, item }).then((req) =>
      app.request(req, undefined, env),
    );
  expect((await push(forged, 0)).status).toBe(200);
  expect((await push(valid, 1)).status).toBe(200);
  const headers = (await request("/unused", member.token, {})).headers;
  const response = await app.request(
    new Request(`${origin}/api/sync?workspace=${workspaceId}`, { headers }),
    undefined,
    env,
  );
  expect(response.status).toBe(200);
  const history = pullSchema.parse(await response.json());
  expect(history.events.map((event) => event.item)).toEqual([forged, valid]);
  const failure = await decryptItem(key, history.events[0].item).catch((error: unknown) => error);
  expect(failure).toBeInstanceOf(DOMException);
  expect(await decryptItem(key, history.events[1].item)).toEqual({ audit: "valid repair" });
});

function derInteger(bytes: Uint8Array) {
  let offset = 0;
  while (offset < bytes.length - 1 && bytes[offset] === 0) offset++;
  const value = [...bytes.subarray(offset)];
  if (value[0] & 128) value.unshift(0);
  return [2, value.length, ...value];
}
async function signedAssertion(
  pair: CryptoKeyPair,
  id: string,
  challenge: string,
  userHandle: string | undefined,
  details: { origin?: string; rpId?: string; flags?: number; counter?: number } = {},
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

async function authenticator() {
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
    ...decode(jwk.x!),
    34,
    88,
    32,
    ...decode(jwk.y!),
  ]);
  const user = await register(encode(cose));
  return { pair, user };
}

test.each(["login", "reauth"])(
  "SA-03: %s rejects a signed assertion with another account's userHandle",
  async (purpose) => {
    const { pair, user } = await authenticator();
    const other = await register();
    const sessions = await accounts.listSessions(user.bundle.id);
    const session = await accounts.session(await tokenHash(user.token));
    const options = await app.request(
      await request(`/auth/${purpose}/options`, user.token, {}),
      undefined,
      env,
    );
    const challengeCookie = options.headers.get("Set-Cookie")!.split(";")[0];
    const optionsBody = (await options.json()) as { challenge: string };
    const assertion = await signedAssertion(
      pair,
      user.credentialId,
      optionsBody.challenge,
      encode(new TextEncoder().encode(other.bundle.id)),
    );
    const response = await app.request(
      await request(
        `/auth/${purpose}/verify`,
        user.token,
        assertion,
        `${challengeCookie}; __Host-veylo_device=${user.deviceToken}`,
      ),
      undefined,
      env,
    );
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "PASSKEY_INVALID" });
    expect(response.headers.get("Set-Cookie") ?? "").not.toContain("__Host-veylo_session=");
    expect((await accounts.passkey(user.credentialId))?.counter).toBe(0);
    expect(await accounts.listSessions(user.bundle.id)).toEqual(sessions);
    expect(await accounts.session(await tokenHash(user.token))).toEqual(session);
  },
);

test.each(
  [
    { kind: "valid", details: {} },
    { kind: "origin", details: { origin: "https://other.example.org" } },
    { kind: "rpId", details: { rpId: "other.example.org" } },
    { kind: "challenge", details: {} },
    { kind: "no-uv", details: { flags: 1 } },
    { kind: "no-up", details: { flags: 4 } },
    { kind: "signature", details: {} },
    { kind: "no-handle", details: {} },
    { kind: "counter-zero", details: { counter: 0 } },
  ].flatMap((control) => ["login", "reauth"].map((purpose) => ({ ...control, purpose }))),
)("WebAuthn real-signature control: $purpose / $kind", async ({ kind, details, purpose }) => {
  const { pair, user } = await authenticator();
  const session = await accounts.session(await tokenHash(user.token));
  const options = await app.request(
    await request(`/auth/${purpose}/options`, user.token, {}),
    undefined,
    env,
  );
  const challengeCookie = options.headers.get("Set-Cookie")!.split(";")[0];
  const optionsBody = (await options.json()) as { challenge: string };
  const assertion = await signedAssertion(
    pair,
    user.credentialId,
    kind === "challenge" ? randomToken() : optionsBody.challenge,
    kind === "no-handle" ? undefined : encode(new TextEncoder().encode(user.bundle.id)),
    details,
  );
  if (kind === "signature") {
    const signature = decode(assertion.response.signature);
    signature[signature.length - 1] ^= 1;
    assertion.response.signature = encode(signature);
  }
  const response = await app.request(
    await request(
      `/auth/${purpose}/verify`,
      user.token,
      assertion,
      `${challengeCookie}; __Host-veylo_device=${user.deviceToken}`,
    ),
    undefined,
    env,
  );
  const accepted = ["valid", "counter-zero"].includes(kind);
  expect(response.status).toBe(accepted ? 200 : 400);
  if (accepted)
    expect(await response.json()).toMatchObject(
      purpose === "login" ? { userId: user.bundle.id, approved: true } : { ok: true },
    );
  else {
    expect(await response.json()).toEqual({ error: kind === "signature" ? "" : "PASSKEY_INVALID" });
    expect(response.headers.get("Set-Cookie") ?? "").not.toContain("__Host-veylo_session=");
    expect((await accounts.passkey(user.credentialId))?.counter).toBe(0);
    expect(await accounts.session(await tokenHash(user.token))).toEqual(session);
  }
});

async function workspaceState(id: string) {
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
async function workspaceChange(user: User, target: string) {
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

test.each(
  ["rename", "invite", "stop", "join"].flatMap((target) =>
    ["revoke", "logout-all", "expire"].map((loss) => ({ target, loss })),
  ),
)("SA-01: workspace $target rejects $loss without partial changes", async ({ target, loss }) => {
  const user = await register();
  await addDevice(user.bundle.id, "approved");
  const write = await workspaceChange(user, target);
  const before = await workspaceState(write.workspace.id);
  const held = await holdBody(await request(write.path, user.token, write.body, "", write.method));
  try {
    await loseAccess(user, loss);
  } finally {
    held.resume();
  }
  expect((await held.response).status).toBe(401);
  expect(await workspaceState(write.workspace.id)).toEqual(before);
});

test.each(["keys", "stop"])(
  "SA-01: %s rechecks recent authentication at commit",
  async (target) => {
    const user = await register();
    const write =
      target === "keys" ? await pendingWrite(user, "keys") : await workspaceChange(user, "stop");
    const held = await holdBody(
      await request(write.path, user.token, write.body, "", write.method),
    );
    try {
      await loseAccess(user, "reauth");
    } finally {
      held.resume();
    }
    expect((await held.response).status).toBe(403);
    expect((await accounts.account(user.bundle.id))?.bundleVersion).toBe(1);
    if ("workspace" in write)
      expect((await accounts.vault(user.bundle.id, write.workspace.id))?.keyVersion).toBe(1);
  },
);

test.each(["revoke", "logout-all", "expire"])(
  "SA-01: file upload cleans its own R2 object after %s at registration",
  async (loss) => {
    const user = await register();
    await addDevice(user.bundle.id, "approved");
    const write = await pendingWrite(user, "file");
    const gate = spyOn(D1AccountRepository.prototype, "addAttachment");
    const original = gate.getMockImplementation();
    if (!original) throw new Error("Missing attachment implementation");
    gate.mockImplementation(async function (this: D1AccountRepository, ...args) {
      expect((await env.FILES.list({ prefix: `${user.bundle.id}/` })).objects).toHaveLength(1);
      await loseAccess(user, loss);
      return original.apply(this, args);
    });
    try {
      const response = await app.request(
        await request(write.path, user.token, write.body, "", write.method),
        undefined,
        env,
      );
      expect(response.status).toBe(401);
      expect(await accounts.attachment(write.path.slice("/files/".length))).toBeUndefined();
      expect((await env.FILES.list({ prefix: `${user.bundle.id}/` })).objects).toHaveLength(0);
    } finally {
      gate.mockRestore();
    }
  },
);

test.each(
  ["revoke", "logout-all", "expire"].flatMap((loss) =>
    [0, 1].map((baseVersion) => ({ loss, baseVersion })),
  ),
)(
  "SA-01: WebSocket rejects $loss at persistence (baseVersion $baseVersion)",
  async ({ loss, baseVersion }) => {
    const user = await register();
    await addDevice(user.bundle.id, "approved");
    const item = encryptedItem({ vaultId: user.bundle.vaults[0].id });
    const repository = new D1ItemRepository(db);
    if (baseVersion)
      await repository.push(user.bundle.id, { id: item.revisionId, baseVersion: 0, item });
    const next = { ...item, revisionId: crypto.randomUUID() };
    const messages: string[] = [];
    const socket = {
      deserializeAttachment: () => ({
        userId: user.bundle.id,
        sessionId: sessionHash,
        pageId: item.id,
        humanExpiresAt: Date.now() + 600000,
      }),
      send: (message: string) => messages.push(message),
      close: () => {},
    };
    const sessionHash = await tokenHash(user.token);
    const gate = spyOn(D1ItemRepository.prototype, "push");
    const original = gate.getMockImplementation();
    if (!original) throw new Error("Missing item implementation");
    gate.mockImplementation(async function (this: D1ItemRepository, ...args) {
      await loseAccess(user, loss);
      return original.apply(this, args);
    });
    const room = new PageRoom({ getWebSockets: () => [] } as unknown as DurableObjectState, env);
    try {
      await room.webSocketMessage(
        socket as unknown as WebSocket,
        JSON.stringify({ id: next.revisionId, baseVersion, item: next }),
      );
      expect(messages.map((message) => pageSocketMessageSchema.parse(JSON.parse(message)))).toEqual(
        [
          {
            type: "error",
            mutationId: next.revisionId,
            status: 401,
            data: { error: "SYNC_FAILED" },
          },
        ],
      );
      expect((await repository.pull(user.bundle.id, 0)).events.map((event) => event.item)).toEqual(
        baseVersion ? [item] : [],
      );
    } finally {
      gate.mockRestore();
    }
  },
);

test.each(["revoke", "logout-all", "expire", "reauth"])(
  "SA-01: ending sessions rejects %s at persistence",
  async (loss) => {
    const user = await register();
    await addDevice(user.bundle.id, "approved");
    const gate = spyOn(D1AccountRepository.prototype, "removeSessions");
    const original = gate.getMockImplementation();
    if (!original) throw new Error("Missing session implementation");
    let before: Awaited<ReturnType<typeof accounts.listSessions>> = [];
    gate.mockImplementation(async function (this: D1AccountRepository, userId) {
      gate.mockRestore();
      await loseAccess(user, loss);
      before = await accounts.listSessions(userId);
      return original.call(this, userId);
    });
    try {
      const response = await app.request(
        await request("/sessions/revoke", user.token, {}),
        undefined,
        env,
      );
      expect(response.status).toBe(loss === "reauth" ? 403 : 401);
      expect(await accounts.listSessions(user.bundle.id)).toEqual(before);
    } finally {
      gate.mockRestore();
    }
  },
);

test("SA-01: authorized session deletion removes every session in its single statement", async () => {
  const user = await register();
  await accounts.startSession({
    id: randomToken(),
    userId: user.bundle.id,
    deviceId: user.deviceId,
    expiresAt: Date.now() + 600000,
    reauthAt: Date.now(),
    createdAt: Date.now(),
  });
  const response = await app.request(
    await request("/sessions/revoke", user.token, {}),
    undefined,
    env,
  );
  expect(response.status).toBe(200);
  expect(await accounts.listSessions(user.bundle.id)).toEqual([]);
});

test("SA-01: an attachment retry cannot delete another upload's registered object", async () => {
  const user = await register();
  const write = await pendingWrite(user, "file");
  const gate = spyOn(D1AccountRepository.prototype, "addAttachment");
  const original = gate.getMockImplementation();
  if (!original) throw new Error("Missing attachment implementation");
  gate.mockImplementation(async function (this: D1AccountRepository, ...args) {
    gate.mockRestore();
    const competing = await app.request(
      await request(write.path, user.token, write.body, "", write.method),
      undefined,
      env,
    );
    expect(competing.status).toBe(200);
    return original.apply(this, args);
  });
  try {
    const response = await app.request(
      await request(write.path, user.token, write.body, "", write.method),
      undefined,
      env,
    );
    expect(response.status).toBe(200);
    const saved = await accounts.attachment(write.path.slice("/files/".length));
    expect(saved).toBeDefined();
    expect(await (await env.FILES.get(saved!.objectKey))?.json()).toEqual(write.body);
    expect(
      (await env.FILES.list({ prefix: `${user.bundle.id}/` })).objects.map((object) => object.key),
    ).toEqual([saved!.objectKey]);
  } finally {
    gate.mockRestore();
  }
});

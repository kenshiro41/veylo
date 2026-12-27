import * as v from "valibot";
import {
  deviceRecoveryTranscript,
  loginOptionsResponseSchema,
  reauthOptionsResponseSchema,
} from "../packages/shared/src/index";
import {
  deriveRecoveryAuthKeyPair,
  generateDeviceKeyPair,
  signDeviceProof,
  signRecoveryChallenge,
} from "../packages/crypto/src/index";
import {
  registerFixtureHooks,
  db,
  accounts,
  env,
  bucket,
  register,
  addDevice,
  request,
  candidateHoldBody,
  loseAccess,
  pendingWrite,
  signedAssertion,
  authenticator,
  workspaceState,
  workspaceChange,
} from "./security-audit.fixture";
import { requireValue } from "../tests/fixtures/required";
import { expect, spyOn, test } from "bun:test";
import { app } from "../apps/api/src/index";
import { PageRoom } from "../apps/api/src/sync/page-room";
import { D1AccountRepository, D1ItemRepository } from "../packages/db/src/index";
import { randomToken, tokenHash } from "../packages/auth/src/index";
import { encode, decode } from "../packages/crypto/src/index";
import { encryptedItem } from "../tests/fixtures/encrypted"; // Unfixed findings remain characterizations; SA-01 asserts rejection without persisted effects.
registerFixtureHooks();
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
  ].flatMap((control) => (["login", "reauth"] as const).map((purpose) => ({ ...control, purpose }))),
)("WebAuthn real-signature control: $purpose / $kind", async ({ kind, details, purpose }) => {
  const { pair, user } = await authenticator();
  const session = await accounts.session(await tokenHash(user.token));
  const options = await app.request(
    await request(
      `/auth/${purpose}/options`,
      user.token,
      {},
      `__Host-veylo_device=${user.deviceToken}`,
    ),
    undefined,
    env,
  );
  const challengeCookie = requireValue(options.headers.get("Set-Cookie")).split(";")[0];
  const optionsBody = v.parse(
    purpose === "login" ? loginOptionsResponseSchema : reauthOptionsResponseSchema,
    await options.json(),
  );
  const devicePair = await generateDeviceKeyPair(optionsBody.deviceId);
  const deviceProof = {
    deviceId: devicePair.deviceId,
    signPublicKey: devicePair.signPublicKey,
    encryptPublicKey: devicePair.encryptPublicKey,
    signature: await signDeviceProof(devicePair.signPrivateKey, {
      purpose,
      challenge: optionsBody.challenge,
      deviceId: devicePair.deviceId,
      signPublicKey: devicePair.signPublicKey,
      encryptPublicKey: devicePair.encryptPublicKey,
    }),
  };
  const assertion = await signedAssertion(
    pair,
    user.credentialId,
    kind === "challenge" ? randomToken() : optionsBody.challenge,
    {
      userHandle:
        kind === "no-handle" ? undefined : encode(new TextEncoder().encode(user.bundle.id)),
      details,
    },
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
      { response: assertion, deviceProof },
      `${challengeCookie}; __Host-veylo_device=${user.deviceToken}`,
    ),
    undefined,
    env,
  );
  const accepted =
    ["valid", "counter-zero"].includes(kind) || (purpose === "reauth" && kind === "no-handle");
  expect(response.status).toBe(accepted ? 200 : 400);
  if (accepted)
    expect(await response.json()).toMatchObject(
      purpose === "login" ? { userId: user.bundle.id, approved: true } : { ok: true },
    );
  else {
    expect(await response.json()).toEqual({ error: "PASSKEY_INVALID" });
    expect(response.headers.get("Set-Cookie") ?? "").not.toContain("__Host-veylo_session=");
    expect((await accounts.passkey(user.credentialId))?.counter).toBe(0);
    expect(await accounts.session(await tokenHash(user.token))).toEqual(session);
  }
});
test.each(
  ["rename", "invite", "stop", "join"].flatMap((target) =>
    ["revoke", "logout-all", "expire"].map((loss) => ({ target, loss })),
  ),
)("SA-01: workspace $target rejects $loss without partial changes", async ({ target, loss }) => {
  const user = await register();
  await addDevice(user.bundle.id, "approved");
  const write = await workspaceChange(user, target);
  const before = await workspaceState(write.workspace.id);
  const held = await candidateHoldBody(
    await request(write.path, user.token, write.body, "", write.method),
  );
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
    const held = await candidateHoldBody(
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
      expect((await bucket.list({ prefix: `${user.bundle.id}/` })).objects).toHaveLength(1);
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
      expect((await bucket.list({ prefix: `${user.bundle.id}/` })).objects).toHaveLength(0);
    } finally {
      gate.mockRestore();
    }
  },
);
test.each(
  ["revoke", "logout-all", "expire", "individual"].flatMap((loss) =>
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
    const closures: [number, string][] = [];
    const socket = {
      deserializeAttachment: () => ({
        userId: user.bundle.id,
        sessionId: sessionHash,
        pageId: item.id,
        sessionExpiresAt: Date.now() + 600000,
      }),
      send: (message: string) => messages.push(message),
      serializeAttachment: () => {},
      close: (code: number, reason: string) => {
        closures.push([code, reason]);
      },
    };
    const sessionHash = await tokenHash(user.token);
    const gate = spyOn(D1ItemRepository.prototype, "push");
    const original = gate.getMockImplementation();
    if (!original) throw new Error("Missing item implementation");
    gate.mockImplementation(async function (this: D1ItemRepository, ...args) {
      if (loss === "individual") await revokeFromOtherSession(user);
      else await loseAccess(user, loss);
      return original.apply(this, args);
    });
    const room = new PageRoom(
      { id: { equals: () => true }, acceptWebSocket() {}, getWebSockets: () => [] },
      env,
    );
    try {
      await room.webSocketMessage(
        socket,
        JSON.stringify({ id: next.revisionId, baseVersion, item: next }),
      );
      expect(messages).toEqual([]);
      expect(closures).toEqual([[1008, "SESSION_EXPIRED"]]);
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

async function makeSecondAuthenticator(userId: string) {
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
  const credentialId = randomToken();
  await accounts.addPasskey(userId, {
    id: credentialId,
    publicKey: encode(cose),
    counter: 0,
    transports: ["internal"],
  });
  return { pair, credentialId };
}

async function issueAuthChallenge(
  purpose: "login" | "reauth",
  user: Awaited<ReturnType<typeof register>>,
  ip: string,
) {
  const req = await request(
    `/auth/${purpose}/options`,
    user.token,
    {},
    `__Host-veylo_device=${user.deviceToken}`,
  );
  req.headers.set("CF-Connecting-IP", ip);
  const res = await app.request(req, undefined, env);
  expect(res.status).toBe(200);
  const challengeCookie = requireValue(res.headers.get("Set-Cookie")).split(";")[0];
  const body = v.parse(
    purpose === "login" ? loginOptionsResponseSchema : reauthOptionsResponseSchema,
    await res.json(),
  );
  return { challengeCookie, challenge: body.challenge, deviceId: body.deviceId };
}

async function sendAuthVerify(params: {
  purpose: "login" | "reauth";
  user: Awaited<ReturnType<typeof register>>;
  pair: CryptoKeyPair;
  credentialId: string;
  challengeCookie: string;
  challenge: string;
  deviceId: string;
  ip: string;
  validSignature: boolean;
  devicePair?: Awaited<ReturnType<typeof generateDeviceKeyPair>>;
  counter?: number;
}) {
  const { purpose, user, pair, credentialId, challengeCookie, challenge, deviceId, ip } = params;
  const devicePair = params.devicePair ?? (await generateDeviceKeyPair(deviceId));
  const deviceProof = {
    deviceId: devicePair.deviceId,
    signPublicKey: devicePair.signPublicKey,
    encryptPublicKey: devicePair.encryptPublicKey,
    signature: await signDeviceProof(devicePair.signPrivateKey, {
      purpose,
      challenge,
      deviceId: devicePair.deviceId,
      signPublicKey: devicePair.signPublicKey,
      encryptPublicKey: devicePair.encryptPublicKey,
    }),
  };
  const assertion = await signedAssertion(pair, credentialId, challenge, {
    details: { counter: params.counter },
    userHandle: encode(new TextEncoder().encode(user.bundle.id)),
  });
  if (!params.validSignature) {
    const signature = decode(assertion.response.signature);
    signature[signature.length - 1] ^= 1;
    assertion.response.signature = encode(signature);
  }
  const req = await request(
    `/auth/${purpose}/verify`,
    user.token,
    { response: assertion, deviceProof },
    `${challengeCookie}; __Host-veylo_device=${user.deviceToken}`,
  );
  req.headers.set("CF-Connecting-IP", ip);
  return app.request(req, undefined, env);
}

test("reauth resets distributed failure counters on valid authentication", async () => {
  const { pair, user } = await authenticator();
  for (let i = 0; i < 3; i++) {
    const ch = await issueAuthChallenge("reauth", user, `198.51.100.${i + 1}`);
    const bad = await sendAuthVerify({
      purpose: "reauth",
      user,
      pair,
      credentialId: user.credentialId,
      ...ch,
      ip: `198.51.100.${i + 1}`,
      validSignature: false,
    });
    expect(bad.status).toBe(400);
  }
  const beforeSuccess = await db
    .prepare("SELECT failures FROM auth_failure_limits WHERE user_id = ?")
    .bind(user.bundle.id)
    .all<{ failures: number }>();
  expect(beforeSuccess.results.map((r) => r.failures).sort()).toEqual([3, 3]);

  const goodCh = await issueAuthChallenge("reauth", user, "198.51.100.10");
  const good = await sendAuthVerify({
    purpose: "reauth",
    user,
    pair,
    credentialId: user.credentialId,
    ...goodCh,
    ip: "198.51.100.10",
    validSignature: true,
  });
  expect(good.status).toBe(200);
  const afterSuccess = await db
    .prepare("SELECT count(*) as cnt FROM auth_failure_limits WHERE user_id = ?")
    .bind(user.bundle.id)
    .first<{ cnt: number }>();
  expect(afterSuccess?.cnt).toBe(0);
});

test("reauth isolates throttled passkeys so a backup passkey still succeeds across distinct IPs", async () => {
  const { pair, user } = await authenticator();
  const backup = await makeSecondAuthenticator(user.bundle.id);

  for (let i = 0; i < 10; i++) {
    const ch = await issueAuthChallenge("reauth", user, `198.51.100.${20 + i}`);
    const res = await sendAuthVerify({
      purpose: "reauth",
      user,
      pair,
      credentialId: user.credentialId,
      ...ch,
      ip: `198.51.100.${20 + i}`,
      validSignature: false,
    });
    expect(res.status).toBe(400);
  }

  // 11th attempt on credA from a fresh IP is blocked with 429 even with a valid signature.
  const blockedCh = await issueAuthChallenge("reauth", user, "203.0.113.1");
  const blockedRes = await sendAuthVerify({
    purpose: "reauth",
    user,
    pair,
    credentialId: user.credentialId,
    ...blockedCh,
    ip: "203.0.113.1",
    validSignature: true,
  });
  expect(blockedRes.status).toBe(429);

  // Backup passkey credB still succeeds and clears the account-level counter.
  const backupCh = await issueAuthChallenge("reauth", user, "203.0.113.2");
  const backupRes = await sendAuthVerify({
    purpose: "reauth",
    user,
    pair: backup.pair,
    credentialId: backup.credentialId,
    ...backupCh,
    ip: "203.0.113.2",
    validSignature: true,
  });
  expect(backupRes.status).toBe(200);
});

test("reauth bounds D1 state to a single account row across floods of distinct unknown credential IDs", async () => {
  const { pair, user } = await authenticator();
  for (let i = 0; i < 20; i++) {
    const ch = await issueAuthChallenge("reauth", user, `198.51.100.${40 + i}`);
    const res = await sendAuthVerify({
      purpose: "reauth",
      user,
      pair,
      credentialId: `unknown-${randomToken()}`,
      ...ch,
      ip: `198.51.100.${40 + i}`,
      validSignature: false,
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "PASSKEY_INVALID" });
  }
  const rows = await db
    .prepare("SELECT scope, failures FROM auth_failure_limits WHERE user_id = ?")
    .bind(user.bundle.id)
    .all<{ scope: string; failures: number }>();
  expect(rows.results).toEqual([{ scope: "reauth_account", failures: 20 }]);

  const blockedOpt = await request("/auth/reauth/options", user.token, {});
  blockedOpt.headers.set("CF-Connecting-IP", "203.0.113.50");
  expect((await app.request(blockedOpt, undefined, env)).status).toBe(429);
});

test("unauthenticated login prevents third-party lockout, enumeration, and D1 state growth", async () => {
  const { pair, user } = await authenticator();
  for (let i = 0; i < 15; i++) {
    const ch = await issueAuthChallenge("login", user, `198.51.100.${80 + i}`);
    const credId = i % 2 === 0 ? user.credentialId : `unknown-${randomToken()}`;
    const res = await sendAuthVerify({
      purpose: "login",
      user,
      pair,
      credentialId: credId,
      ...ch,
      ip: `198.51.100.${80 + i}`,
      validSignature: false,
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "PASSKEY_INVALID" });
  }
  const rows = await db
    .prepare("SELECT count(*) as cnt FROM auth_failure_limits WHERE user_id = ?")
    .bind(user.bundle.id)
    .first<{ cnt: number }>();
  expect(rows?.cnt).toBe(0);

  const validCh = await issueAuthChallenge("login", user, "203.0.113.99");
  const validRes = await sendAuthVerify({
    purpose: "login",
    user,
    pair,
    credentialId: user.credentialId,
    ...validCh,
    ip: "203.0.113.99",
    validSignature: true,
  });
  expect(validRes.status).toBe(200);
});

test("device recovery enforces atomic multi-PoP rate limits, blocks until TTL expiry, and resets on valid recovery", async () => {
  const user = await register();
  const recoveryKey = randomToken();
  const recoveryAuth = await deriveRecoveryAuthKeyPair(recoveryKey, user.bundle.id);
  await accounts.setRecoveryPublicKey(user.bundle.id, recoveryAuth.publicKey);

  const pendingDeviceId = crypto.randomUUID();
  const pendingToken = randomToken();
  const now = Date.now();
  await accounts.addDevice({
    id: pendingDeviceId,
    userId: user.bundle.id,
    tokenHash: randomToken(),
    name: "pending-recover",
    status: "pending",
    createdAt: now,
    lastSeenAt: now,
  });
  await accounts.startSession({
    id: await tokenHash(pendingToken),
    userId: user.bundle.id,
    deviceId: pendingDeviceId,
    expiresAt: now + 600_000,
    reauthAt: now,
    createdAt: now,
  });

  const devicePair = await generateDeviceKeyPair(pendingDeviceId);
  const challenges: { challenge: string; cookie: string }[] = [];
  for (let i = 0; i < 15; i++) {
    const optReq = await request("/devices/recover/options", pendingToken, {});
    optReq.headers.set("CF-Connecting-IP", `198.51.100.${100 + i}`);
    const optRes = await app.request(optReq, undefined, env);
    expect(optRes.status).toBe(200);
    const cookie = requireValue(optRes.headers.get("Set-Cookie")).split(";")[0];
    const body = (await optRes.json()) as { challenge: string };
    challenges.push({ challenge: body.challenge, cookie });
  }

  const responses = await Promise.all(
    challenges.map(async ({ challenge, cookie }, i) => {
      const deviceProof = {
        deviceId: devicePair.deviceId,
        signPublicKey: devicePair.signPublicKey,
        encryptPublicKey: devicePair.encryptPublicKey,
        signature: await signDeviceProof(devicePair.signPrivateKey, {
          purpose: "device-recover",
          challenge,
          deviceId: devicePair.deviceId,
          signPublicKey: devicePair.signPublicKey,
          encryptPublicKey: devicePair.encryptPublicKey,
        }),
      };
      const req = await request(
        "/devices/recover/verify",
        pendingToken,
        {
          deviceProof,
          recoverySignature: "A".repeat(86),
          revokeOtherDevices: false,
        },
        cookie,
      );
      req.headers.set("CF-Connecting-IP", `203.0.113.${100 + i}`);
      return app.request(req, undefined, env);
    }),
  );

  const statuses = responses.map((r) => r.status);
  expect(statuses.filter((s) => s === 400)).toHaveLength(10);
  expect(statuses.filter((s) => s === 429)).toHaveLength(5);

  const blockedOpt = await request("/devices/recover/options", pendingToken, {});
  blockedOpt.headers.set("CF-Connecting-IP", "203.0.113.200");
  expect((await app.request(blockedOpt, undefined, env)).status).toBe(429);

  // Expire TTL in D1 and confirm valid recovery succeeds and clears the row.
  await db
    .prepare("UPDATE auth_failure_limits SET blocked_until = ?, window_ends_at = ? WHERE user_id = ?")
    .bind(Date.now() - 1, Date.now() - 1, user.bundle.id)
    .run();

  const optReq = await request("/devices/recover/options", pendingToken, {});
  const optRes = await app.request(optReq, undefined, env);
  expect(optRes.status).toBe(200);
  const optCookie = requireValue(optRes.headers.get("Set-Cookie")).split(";")[0];
  const { challenge } = (await optRes.json()) as { challenge: string };

  const deviceProof = {
    deviceId: devicePair.deviceId,
    signPublicKey: devicePair.signPublicKey,
    encryptPublicKey: devicePair.encryptPublicKey,
    signature: await signDeviceProof(devicePair.signPrivateKey, {
      purpose: "device-recover",
      challenge,
      deviceId: devicePair.deviceId,
      signPublicKey: devicePair.signPublicKey,
      encryptPublicKey: devicePair.encryptPublicKey,
    }),
  };
  const recoverySignature = await signRecoveryChallenge(
    recoveryKey,
    user.bundle.id,
    deviceRecoveryTranscript({
      challenge,
      userId: user.bundle.id,
      deviceId: pendingDeviceId,
      signPublicKey: devicePair.signPublicKey,
      encryptPublicKey: devicePair.encryptPublicKey,
      revokeOtherDevices: false,
    }),
  );
  const background: Promise<unknown>[] = [];
  const verifyRes = await app.request(
    await request(
      "/devices/recover/verify",
      pendingToken,
      { deviceProof, recoverySignature, revokeOtherDevices: false },
      optCookie,
    ),
    undefined,
    env,
    {
      waitUntil: (promise) => {
        background.push(promise);
      },
      passThroughOnException() {},
      props: {},
    },
  );
  await Promise.all(background);
  expect(verifyRes.status).toBe(200);
  const remaining = await db
    .prepare("SELECT count(*) as cnt FROM auth_failure_limits WHERE user_id = ?")
    .bind(user.bundle.id)
    .first<{ cnt: number }>();
  expect(remaining?.cnt).toBe(0);
});

test.each(["initial", "intermediate"])(
  "reauth rejects stale tokens and challenges, and honors delayed logout from the %s generation",
  async (generation) => {
    const { pair, user } = await authenticator();
    const ip = "198.51.100.87";
    const old = await issueAuthChallenge("reauth", user, ip);
    const current = await issueAuthChallenge("reauth", user, ip);
    const devicePair = await generateDeviceKeyPair(user.deviceId);
    const verify = (token: string, challenge: typeof old, counter = 1) =>
      sendAuthVerify({
        purpose: "reauth",
        user: { ...user, token },
        devicePair,
        counter,
        pair,
        credentialId: user.credentialId,
        ip,
        validSignature: true,
        ...challenge,
      });
    const result = await verify(user.token, current);
    expect(result.status).toBe(200);
    const cookie = requireValue(
      result.headers
        .get("Set-Cookie")
        ?.split(/,\s*(?=__Host-)/u)
        .find((s) => s.startsWith("__Host-veylo_session=")),
    );
    for (const attribute of ["HttpOnly", "Secure", "Path=/", "SameSite=Strict", "Max-Age=86400"])
      expect(cookie.includes(attribute)).toBe(true);
    const replacement = requireValue(
      /^__Host-veylo_session=([\w-]{43}\.[0-9a-f]{64});/u.exec(cookie)?.[1],
    );
    const hash = await tokenHash(replacement);
    expect((await accounts.session(hash))?.session).toMatchObject({
      userId: user.bundle.id,
      deviceId: user.deviceId,
      credentialId: user.credentialId,
    });
    expect(await accounts.session(replacement)).toBeUndefined();
    expect(
      (await app.request(await request("/auth/reauth/options", user.token, {}), undefined, env))
        .status,
    ).toBe(401);
    const stale = await verify(replacement, old);
    expect(stale.status).toBe(400);
    expect(await stale.json()).toEqual({ error: "SESSION_CHANGED" });
    const second = await verify(
      replacement,
      await issueAuthChallenge("reauth", { ...user, token: replacement }, ip),
      2,
    );
    expect(second.status).toBe(200);
    const latest = requireValue(
      /__Host-veylo_session=([^;]+)/u.exec(second.headers.get("Set-Cookie") ?? "")?.[1],
    );
    const latestHash = await tokenHash(latest);
    expect(latest.split(".")[1]).toBe(await tokenHash(user.token));
    expect(await accounts.session(latest.split(".")[1])).toBeUndefined();
    expect(await accounts.session(hash)).toBeUndefined();
    expect(await accounts.session(latestHash)).toBeDefined();
    const independent = randomToken();
    const { session } = requireValue(await accounts.session(latestHash));
    await accounts.startSession({ ...session, id: await tokenHash(independent), familyId: null });
    const logout = await app.request(
      await request(
        "/logout",
        generation === "initial" ? user.token : replacement,
        {},
        `__Host-veylo_device=${user.deviceToken}`,
      ),
      undefined,
      env,
    );
    expect(logout.status).toBe(200);
    expect(await accounts.session(latestHash)).toBeUndefined();
    expect(await accounts.session(await tokenHash(independent))).toBeDefined();
  },
);

async function revokeFromOtherSession(user: Awaited<ReturnType<typeof register>>) {
  const manager = randomToken();
  const { session } = requireValue(await accounts.session(await tokenHash(user.token)));
  await accounts.startSession({ ...session, id: await tokenHash(manager) });
  const revoke = async (token: string) =>
    app.request(await request(`/sessions/${session.managementId}/revoke`, token, {}), undefined, env);
  expect((await revoke((await register()).token)).status).toBe(404);
  expect((await revoke(manager)).status).toBe(200);
  const denied = await request("/sessions", user.token, undefined, "", "GET");
  expect((await app.request(denied, undefined, env)).status).toBe(401);
}

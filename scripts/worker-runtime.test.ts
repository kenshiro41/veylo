import * as v from "valibot";
const count = () => db.prepare("SELECT count(*) AS count FROM sync_events").first("count");
const challenges = () => db.prepare("SELECT count(*) AS count FROM auth_challenges").first("count");
import {
  registerFixtureHooks,
  origin,
  pageId,
  ownerCredentialId,
  runtime,
  db,
  peerDevice,
  runtimeLogs,
  request,
  connect,
  eventMessage,
  receive,
} from "./worker-runtime.fixture";
import { requireValue } from "../tests/fixtures/required";
import {
  deviceChallengeSchema,
  deviceGrantClaimResponseSchema,
  deviceSchema,
  eventSchema,
  pageSocketMessageSchema,
  pullSchema,
} from "../packages/shared/src/index";
import {
  decryptItem,
  encryptAttachment,
  encryptItem,
  generateDeviceKeyPair,
  generateRecoveryKey,
  rotateVaultWithNewAccessKey,
  setupSyncedVault,
  signDeviceProof,
  unlockWithAccessKey,
  unwrapVaultAccessKeyForDevice,
  wrapVaultAccessKeyForDevice,
} from "../packages/crypto/src/index";
import { expect, test } from "bun:test";
import { encryptedItem } from "../tests/fixtures/encrypted";
import legacy from "../tests/fixtures/legacy-backup.json";
import { humanCookie } from "../tests/fixtures/human";
import { tokenHash } from "../packages/auth/src/index";
registerFixtureHooks();
test("workerd serves the API and generates WebAuthn challenges with Secure cookies", async () => {
  expect(await (await request("/health")).json()).toEqual({ ok: true });
  const options = await request("/auth/login/options", { method: "POST", body: "{}" });
  expect(options.status).toBe(200);
  expect(options.headers.get("Set-Cookie")).toContain("__Host-veylo_challenge=");
  expect(options.headers.get("Set-Cookie")).toContain("Secure");
  expect(await options.json()).toMatchObject({ rpId: new URL(origin).hostname });
  expect(
    (
      await request("/auth/login/options", {
        method: "POST",
        body: "{}",
        headers: { Origin: "https://other.example.org" },
      })
    ).status,
  ).toBe(403);
});
test("workerd enforces Turnstile on unauthenticated entrypoints while allowing valid sessions", async () => {
  const before = await challenges();
  for (const path of ["/auth/login/options", "/auth/register/verify"]) {
    const response = await request(path, { method: "POST", body: "{}" }, false);
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({
      error: "TURNSTILE_REQUIRED",
      sitekey: "0x4runtime-test",
    });
  }
  for (const path of ["/sync", "/keys", `/pages/${pageId}/socket`]) {
    const response = await request(
      path,
      { method: "POST", body: "{}", headers: { Cookie: "" } },
      false,
    );
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({
      error: "TURNSTILE_REQUIRED",
      sitekey: "0x4runtime-test",
    });
  }
  expect(await challenges()).toBe(before);
  const forged = await humanCookie("attacker-key");
  expect(
    (
      await request(
        "/auth/login/options",
        { method: "POST", body: "{}", headers: { Cookie: `__Host-veylo_session=owner-token; ${forged}` } },
        false,
      )
    ).status,
  ).toBe(403);
  const expired = await humanCookie("runtime-test-secret", true, Date.now() - 1);
  expect(
    (
      await request(
        "/auth/login/options",
        { method: "POST", body: "{}", headers: { Cookie: `__Host-veylo_session=owner-token; ${expired}` } },
        false,
      )
    ).status,
  ).toBe(403);
  expect(
    (
      await request(
        "/keys",
        { headers: { Cookie: `__Host-veylo_session=owner-token; ${expired}` } },
        false,
      )
    ).status,
  ).toBe(200);
  expect(
    (await request("/me", { headers: { Cookie: "__Host-veylo_session=owner-token" } }, false))
      .status,
  ).toBe(200);
});
test("workerd only upgrades authenticated, same-origin connections without requiring Turnstile", async () => {
  const upgrade = { Upgrade: "websocket" };
  for (const [headers, verified, status] of [
    [{ ...upgrade, Cookie: "" }, false, 403],
    [{ ...upgrade, Cookie: "" }, true, 401],
    [{ ...upgrade, Origin: "https://other.example.org" }, true, 403],
    [{ ...upgrade, Cookie: "__Host-veylo_session=expired-token" }, false, 401],
  ] as const) {
    const response = await request("/sync/socket", { headers }, verified);
    expect(response.status).toBe(status);
    expect(response.webSocket).toBeFalsy();
  }
  const authenticated = await request(
    "/sync/socket",
    { headers: { ...upgrade, Cookie: "__Host-veylo_session=owner-token" } },
    false,
  );
  expect(authenticated.status).toBe(101);
  authenticated.webSocket?.accept();
  authenticated.webSocket?.close(1000);
});
test.each(["register", "login", "reauth"])(
  "HTTPS %s verification consumes its challenge and expires its Secure cookie",
  async (purpose) => {
    const options = await request(`/auth/${purpose}/options`, {
      method: "POST",
      body: JSON.stringify(purpose === "register" ? { bundleId: crypto.randomUUID() } : {}),
    });
    expect(options.status).toBe(200);
    if (purpose === "reauth") {
      expect(await options.json()).toMatchObject({
        allowCredentials: [{ id: ownerCredentialId, type: "public-key", transports: ["internal"] }],
        userVerification: "required",
      });
    }
    const challenge = requireValue(options.headers.get("Set-Cookie")).split(";")[0];
    const init = {
      method: "POST",
      body: "null",
      headers: { Cookie: `__Host-veylo_session=owner-token; ${challenge}` },
    };
    const verification = await request(`/auth/${purpose}/verify`, init);
    expect(verification.status).toBe(400);
    expect(await verification.json()).toEqual({ error: "INVALID_REQUEST" });
    const expired = requireValue(verification.headers.get("Set-Cookie"));
    for (const attribute of ["__Host-veylo_challenge=;", "Max-Age=0", "Path=/", "Secure"])
      expect(expired).toContain(attribute);
    const replay = await request(`/auth/${purpose}/verify`, init);
    expect(replay.status).toBe(400);
    expect(await replay.json()).toEqual({ error: "CHALLENGE_EXPIRED" });
  },
);
test("native WebSockets persist, replay, hibernate and reject revoked peers", async () => {
  const owner = await connect("owner-token");
  const peer = await connect("peer-token");
  const peerSender = await connect("peer-token");
  try {
    const item = encryptedItem({ id: pageId, vaultId: legacy.bundle.vaults[0].id });
    const mutation = { id: item.revisionId, baseVersion: 0, item };
    const ack = receive(owner, "ack");
    const event = receive(peer, "sync");
    owner.send(JSON.stringify(mutation));
    const saved = eventMessage(await ack);
    expect(saved).toMatchObject({ version: 1, item });
    expect(v.parse(pageSocketMessageSchema, JSON.parse(await event))).toEqual({
      type: "sync",
      pageId,
      cursor: saved.cursor,
    });
    await requireValue(runtime).unsafeEvictDurableObject("veylo-runtime-test", "PageRoom", {
      name: `personal:${legacy.bundle.id}`,
      webSockets: "hibernate",
    });
    const status = receive(owner, "status");
    owner.send("ping");
    const head = v.parse(pageSocketMessageSchema, JSON.parse(await status));
    expect(head).toMatchObject({ cursor: saved.cursor });
    const replay = receive(owner, "ack");
    owner.send(JSON.stringify(mutation));
    expect(eventMessage(await replay)).toEqual(saved);
    expect(await db.prepare("SELECT count(*) AS count FROM sync_events").first("count")).toBe(1);
    const updated = { ...item, revisionId: crypto.randomUUID() };
    const notification = receive(peer, "sync");
    const response = await request("/sync", {
      method: "POST",
      body: JSON.stringify({ id: updated.revisionId, baseVersion: 1, item: updated }),
    });
    expect(response.status).toBe(200);
    const eventSaved = v.parse(eventSchema, await response.json());
    expect(v.parse(pageSocketMessageSchema, JSON.parse(await notification))).toEqual({
      type: "sync",
      pageId,
      cursor: eventSaved.cursor,
    });
    const page = v.parse(pullSchema, await (await request(`/sync?cursor=${saved.cursor}`)).json());
    expect(page.events).toEqual([eventSaved]);
    await db.prepare("UPDATE devices SET status = 'revoked' WHERE id = ?").bind(peerDevice).run();
    const next = { ...item, revisionId: crypto.randomUUID() };
    const pending = JSON.stringify({ id: next.revisionId, baseVersion: 2, item: next });
    const rejected = new Promise<number>((resolve) =>
      peerSender.addEventListener("close", ({ code }) => resolve(code), { once: true }),
    );
    peerSender.send(pending);
    expect(await rejected).toBe(1008);
    expect(await count()).toBe(2);
    const closed = new Promise<number>((resolve) =>
      peer.addEventListener("close", (candidateEvent) => resolve(candidateEvent.code), {
        once: true,
      }),
    );
    const finalAck = receive(owner, "ack");
    owner.send(pending);
    expect(eventMessage(await finalAck).version).toBe(3);
    expect(await closed).toBe(1008);
  } finally {
    owner.close(1000);
    peer.close(1000);
    peerSender.close(1000);
  }
}, 15000);
test("a D1 failure rolls back without ACK and the same mutation can retry after DO eviction", async () => {
  const before = await db
    .prepare("SELECT mutation_id, version FROM sync_events WHERE item_id = ? ORDER BY version DESC LIMIT 1")
    .bind(pageId)
    .first<{ mutation_id: string; version: number }>();
  const events = await count();
  const item = encryptedItem({ id: pageId, vaultId: legacy.bundle.vaults[0].id });
  const mutation = { id: item.revisionId, baseVersion: requireValue(before).version, item };
  await db
    .prepare(`CREATE TRIGGER review_write_failure BEFORE INSERT ON sync_events
    WHEN NEW.mutation_id = '${mutation.id}' BEGIN
      SELECT RAISE(ABORT, 'injected durable write failure');
    END`)
    .run();
  const socket = await connect("owner-token");
  try {
    const logStart = runtimeLogs.length;
    const response = await request("/sync", { method: "POST", body: JSON.stringify(mutation) });
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: "REQUEST_FAILED" });
    const failure = receive(socket, "error");
    socket.send(JSON.stringify(mutation));
    expect(JSON.parse(await failure)).toMatchObject({ type: "error", status: 500 });
    const logged = runtimeLogs.slice(logStart).join("\n");
    expect(logged).toContain("API_REQUEST_FAILED");
    expect(logged).toContain("WS_SYNC_FAILED");
    for (const value of [
      "Failed query",
      "params:",
      "injected durable write failure",
      legacy.bundle.id,
      pageId,
      item.content.data,
    ])
      expect(logged).not.toContain(value);
    expect(await count()).toBe(events);
    expect(
      await db.prepare("SELECT mutation_id, version FROM sync_events WHERE item_id = ? ORDER BY version DESC LIMIT 1").bind(pageId).first(),
    ).toEqual(before);
    expect(
      await db
        .prepare("SELECT count(*) AS count FROM sync_events WHERE mutation_id = ?")
        .bind(mutation.id)
        .first("count"),
    ).toBe(0);
    await db.prepare("DROP TRIGGER review_write_failure").run();
    await requireValue(runtime).unsafeEvictDurableObject("veylo-runtime-test", "PageRoom", {
      name: `personal:${legacy.bundle.id}`,
      webSockets: "close",
    });
    const reconnected = await connect("owner-token");
    try {
      const ack = receive(reconnected, "ack");
      reconnected.send(JSON.stringify(mutation));
      expect(eventMessage(await ack)).toMatchObject({
        version: requireValue(before).version + 1,
        item,
      });
      expect(await count()).toBe(Number(events) + 1);
    } finally {
      reconnected.close(1000);
    }
  } finally {
    await db.prepare("DROP TRIGGER IF EXISTS review_write_failure").run();
    socket.close();
  }
}, 15000);
test("retries an interrupted WS save through HTTP with exactly one durable revision", async () => {
  const item = encryptedItem({ vaultId: legacy.bundle.vaults[0].id });
  const body = JSON.stringify({ id: item.revisionId, baseVersion: 0, item });
  const socket = await connect("owner-token");
  socket.send(body);
  socket.close(1000);
  const response = await request("/sync", { method: "POST", body });
  expect(response.status).toBe(200);
  const saved = v.parse(eventSchema, await response.json());
  expect(saved).toMatchObject({ item, version: 1 });
  expect(
    await db
      .prepare("SELECT count(*) AS count FROM sync_events WHERE mutation_id = ?")
      .bind(item.revisionId)
      .first("count"),
  ).toBe(1);
});
test("an existing socket stops sending and receiving after logout", async () => {
  const token = "logout-session";
  const session = await tokenHash(token);
  await db
    .prepare(`INSERT INTO sessions (id, user_id, device_id, expires_at, reauth_at, created_at)
      SELECT ?, user_id, device_id, expires_at, reauth_at, created_at FROM sessions WHERE id = ?`)
    .bind(session, await tokenHash("owner-token"))
    .run();
  const sender = await connect(token);
  const receiver = await connect(token);
  try {
    const before = await count();
    const response = await request("/logout", {
      method: "POST",
      body: "{}",
      headers: { Cookie: `__Host-veylo_session=${token}` },
    });
    expect(response.status).toBe(200);
    const item = encryptedItem({ vaultId: legacy.bundle.vaults[0].id });
    const body = JSON.stringify({ id: item.revisionId, baseVersion: 0, item });
    const senderClosed = closedAccess(sender);
    sender.send(body);
    expect(await senderClosed).toBe("SESSION_EXPIRED");
    expect(await count()).toBe(before);
    const receiverClosed = closedAccess(receiver);
    expect((await request("/sync", { method: "POST", body })).status).toBe(200);
    expect(await receiverClosed).toBe("SESSION_EXPIRED");
  } finally {
    sender.close(1000);
    receiver.close(1000);
  }
}, 30000);

function closedAccess(socket: Awaited<ReturnType<typeof connect>>) {
  return new Promise<string>((resolve, reject) => {
    socket.addEventListener("message", () => reject(new Error("Unexpected data frame")));
    socket.addEventListener("close", ({ reason }) => resolve(reason), { once: true });
  });
}

async function seedSyncedRotationAccount(recoveryKey: string) {
  const synced = await setupSyncedVault(recoveryKey);
  const devices = [
    { id: crypto.randomUUID(), token: crypto.randomUUID() },
    { id: crypto.randomUUID(), token: crypto.randomUUID() },
    { id: crypto.randomUUID(), token: crypto.randomUUID() },
  ];
  const dev1 = await generateDeviceKeyPair(devices[0].id);
  const dev2 = await generateDeviceKeyPair(devices[1].id);
  const dev3 = await generateDeviceKeyPair(devices[2].id);
  const pairs = [dev1, dev2, dev3];
  const now = Date.now();
  await db.batch([
    db
      .prepare("INSERT INTO users (id, bundle, access_key_version, created_at) VALUES (?, ?, 1, ?)")
      .bind(synced.bundle.id, JSON.stringify(synced.bundle), now),
    db
      .prepare(
        "INSERT INTO vaults (id, user_id, kind, key_version, updated_at) VALUES (?, ?, 'notes', 1, ?)",
      )
      .bind(synced.bundle.vaults[0].id, synced.bundle.id, now),
    ...devices.flatMap((d, idx) => [
      db
        .prepare(
          `INSERT INTO devices (id, user_id, token_hash, name, status, created_at, last_seen_at,
            sign_public_key, encrypt_public_key, key_fingerprint, approved_at, approved_by_device_id)
           VALUES (?, ?, ?, ?, 'approved', ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          d.id,
          synced.bundle.id,
          d.id,
          `dev-${idx + 1}`,
          now,
          now,
          pairs[idx].signPublicKey,
          pairs[idx].encryptPublicKey,
          pairs[idx].fingerprint,
          now,
          devices[0].id,
        ),
    ]),
  ]);
  for (const [idx, d] of devices.entries()) {
    const grant = await wrapVaultAccessKeyForDevice({
      vakBytes: synced.vakBytes,
      userId: synced.bundle.id,
      approverDeviceId: dev1.deviceId,
      approverSignKey: dev1.signPrivateKey,
      approverSignPublicKey: dev1.signPublicKey,
      targetDeviceId: pairs[idx].deviceId,
      targetSignPublicKey: pairs[idx].signPublicKey,
      targetEncryptPublicKey: pairs[idx].encryptPublicKey,
      accessKeyVersion: 1,
    });
    await db.batch([
      db
        .prepare(
          "INSERT INTO sessions (id, user_id, device_id, expires_at, reauth_at, created_at) VALUES (?, ?, ?, ?, ?, ?)",
        )
        .bind(await tokenHash(d.token), synced.bundle.id, d.id, now + 600_000, now, now),
      db
        .prepare(
          `INSERT INTO device_key_grants
            (id, user_id, target_device_id, approver_device_id, approver_kind, access_key_version,
             ephemeral_public_key, wrapped_key, signature, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          grant.id,
          synced.bundle.id,
          grant.targetDeviceId,
          grant.approverDeviceId,
          grant.approverKind,
          grant.accessKeyVersion,
          grant.ephemeralPublicKey,
          JSON.stringify(grant.wrappedKey),
          grant.signature,
          grant.createdAt,
        ),
    ]);
  }
  return { synced, pairs, tokens: devices.map((d) => d.token) };
}

test("workerd enforces VAK+VMK rotation across D1, R2, WebSocket, grants, and revoked devices", async () => {
  const recoveryKey = generateRecoveryKey();
  const { synced, pairs, tokens } = await seedSyncedRotationAccount(recoveryKey);
  const [dev1, dev2, dev3] = pairs;
  const [tok1, tok2, tok3] = tokens;
  const h1 = { Cookie: `__Host-veylo_session=${tok1}` };
  const h2 = { Cookie: `__Host-veylo_session=${tok2}` };
  const h3 = { Cookie: `__Host-veylo_session=${tok3}` };
  const vaultId = synced.bundle.vaults[0].id;
  const v1Item = encryptedItem({ vaultId });
  const v1Asset = await encryptAttachment(
    requireValue(synced.keys.get(vaultId)),
    vaultId,
    1,
    new Uint8Array([1, 2, 3]),
  );

  expect(
    (await request("/sync", { method: "POST", headers: h1, body: JSON.stringify({ id: v1Item.revisionId, baseVersion: 0, item: v1Item }) })).status,
  ).toBe(200);
  expect(
    (await request(`/files/${v1Asset.id}`, { method: "PUT", headers: h1, body: JSON.stringify(v1Asset) })).status,
  ).toBe(200);
  expect(
    (await request(`/devices/${dev3.deviceId}/revoke`, { method: "POST", headers: h1, body: "{}" })).status,
  ).toBe(200);

  const dev1Ws = await connect(tok1);
  const dev2Ws = await connect(tok2);
  try {
    expect((await request("/keys", { headers: h3 })).status).toBe(401);
    expect((await request(`/files/${v1Asset.id}`, { headers: h3 })).status).toBe(401);
    expect((await request("/devices/grant/claim", { method: "POST", headers: h3, body: "{}" })).status).toBe(401);
    expect((await request("/sync/socket", { headers: { ...h3, Upgrade: "websocket" } })).status).toBe(401);

    const listed = v.parse(v.array(deviceSchema), await (await request("/devices", { headers: h1 })).json());
    const rotated = await rotateVaultWithNewAccessKey(synced.bundle, vaultId, recoveryKey);
    const v2Grants = await Promise.all(
      listed
        .filter((d) => d.status === "approved" && d.signPublicKey && d.encryptPublicKey)
        .map((d) =>
          wrapVaultAccessKeyForDevice({
            vakBytes: rotated.vakBytes,
            userId: synced.bundle.id,
            approverDeviceId: dev1.deviceId,
            approverSignKey: dev1.signPrivateKey,
            approverSignPublicKey: dev1.signPublicKey,
            targetDeviceId: d.id,
            targetSignPublicKey: requireValue(d.signPublicKey),
            targetEncryptPublicKey: requireValue(d.encryptPublicKey),
            accessKeyVersion: 2,
          }),
        ),
    );
    expect(v2Grants.map((g) => g.targetDeviceId).toSorted((a, b) => a.localeCompare(b))).toEqual(
      [dev1.deviceId, dev2.deviceId].toSorted((a, b) => a.localeCompare(b)),
    );

    const updateRes = await request("/keys", {
      method: "POST",
      headers: h1,
      body: JSON.stringify({
        bundle: rotated.bundle,
        baseVersion: 1,
        nextAccessKeyVersion: 2,
        grants: v2Grants,
      }),
    });
    expect(updateRes.status).toBe(200);
    expect(await updateRes.json()).toEqual({ version: 2 });

    expect(await db.prepare("SELECT access_key_version FROM users WHERE id = ?").bind(synced.bundle.id).first("access_key_version")).toBe(2);
    expect(await db.prepare("SELECT key_version FROM vaults WHERE id = ?").bind(vaultId).first("key_version")).toBe(2);
    expect(
      await db.prepare("SELECT count(*) AS count FROM device_key_grants WHERE user_id = ? AND access_key_version = 1").bind(synced.bundle.id).first("count"),
    ).toBe(0);

    const optsRes = await request("/devices/grant/options", {
      method: "POST",
      headers: h2,
      body: "{}",
    });
    const opts = v.parse(deviceChallengeSchema, await optsRes.json());
    const challengeCookie = requireValue(optsRes.headers.get("Set-Cookie")).split(";")[0];
    const proof = await signDeviceProof(dev2.signPrivateKey, {
      purpose: "device-grant",
      challenge: opts.challenge,
      deviceId: dev2.deviceId,
      signPublicKey: dev2.signPublicKey,
      encryptPublicKey: dev2.encryptPublicKey,
    });
    const claimRes = await request("/devices/grant/claim", {
      method: "POST",
      headers: { Cookie: `__Host-veylo_session=${tok2}; ${challengeCookie}` },
      body: JSON.stringify({
        deviceProof: {
          deviceId: dev2.deviceId,
          signPublicKey: dev2.signPublicKey,
          encryptPublicKey: dev2.encryptPublicKey,
          signature: proof,
        },
      }),
    });
    expect(claimRes.status).toBe(200);
    const claimed = v.parse(deviceGrantClaimResponseSchema, await claimRes.json());
    const unwrappedVak = await unwrapVaultAccessKeyForDevice({
      grant: claimed.grant,
      userId: synced.bundle.id,
      approverPublicKey: requireValue(claimed.approverSignPublicKey),
      targetDevice: dev2,
      expectedAccessKeyVersion: 2,
    });
    expect(unwrappedVak).toEqual(rotated.vakBytes);
    await expect(
      unwrapVaultAccessKeyForDevice({
        grant: claimed.grant,
        userId: synced.bundle.id,
        approverPublicKey: dev1.signPublicKey,
        targetDevice: dev3,
        expectedAccessKeyVersion: 2,
      }),
    ).rejects.toThrow();

    const staleSelf = await wrapVaultAccessKeyForDevice({
      vakBytes: synced.vakBytes,
      userId: synced.bundle.id,
      approverDeviceId: dev2.deviceId,
      approverSignKey: dev2.signPrivateKey,
      approverSignPublicKey: dev2.signPublicKey,
      targetDeviceId: dev2.deviceId,
      targetSignPublicKey: dev2.signPublicKey,
      targetEncryptPublicKey: dev2.encryptPublicKey,
      accessKeyVersion: 1,
    });
    expect(
      (await request("/devices/grant/self", { method: "POST", headers: h2, body: JSON.stringify({ grant: staleSelf }) })).status,
    ).toBe(409);

    const staleItem = { ...v1Item, revisionId: crypto.randomUUID(), keyVersion: 1 };
    expect(
      (await request("/sync", { method: "POST", headers: h1, body: JSON.stringify({ id: staleItem.revisionId, baseVersion: 1, item: staleItem }) })).status,
    ).toBe(422);
    const wsError = receive(dev1Ws, "error");
    dev1Ws.send(JSON.stringify({ id: staleItem.revisionId, baseVersion: 1, item: staleItem }));
    expect(JSON.parse(await wsError)).toMatchObject({ type: "error", status: 422 });
    const staleAssetId = crypto.randomUUID();
    expect(
      (
        await request(`/files/${staleAssetId}`, {
          method: "PUT",
          headers: h1,
          body: JSON.stringify({ ...v1Asset, id: staleAssetId, keyVersion: 1 }),
        })
      ).status,
    ).toBe(422);

    const v2Keys = await unlockWithAccessKey(rotated.bundle, unwrappedVak);
    const v2Content = { title: "After rotation" };
    const v2Item = await encryptItem(requireValue(v2Keys.get(vaultId)), vaultId, 2, v1Item.id, v2Content);
    expect(
      (await request("/sync", { method: "POST", headers: h1, body: JSON.stringify({ id: v2Item.revisionId, baseVersion: 1, item: v2Item }) })).status,
    ).toBe(200);
    await expect(unlockWithAccessKey(rotated.bundle, synced.vakBytes)).rejects.toThrow();
    await expect(decryptItem(requireValue(synced.keys.get(vaultId)), v2Item)).rejects.toThrow();
    expect(await decryptItem(requireValue(v2Keys.get(vaultId)), v2Item)).toEqual(v2Content);
    expect((await request("/sync?cursor=0", { headers: h3 })).status).toBe(401);
    expect((await request("/devices/grant/options", { method: "POST", headers: h3, body: "{}" })).status).toBe(401);
    const wsItem = { ...v1Item, revisionId: crypto.randomUUID(), keyVersion: 2 };
    const wsAck = receive(dev2Ws, "ack");
    dev2Ws.send(JSON.stringify({ id: wsItem.revisionId, baseVersion: 2, item: wsItem }));
    expect(eventMessage(await wsAck).version).toBe(3);

    const v2Asset = await encryptAttachment(
      requireValue(v2Keys.get(vaultId)),
      vaultId,
      2,
      new Uint8Array([4, 5, 6]),
    );
    expect(
      (await request(`/files/${v2Asset.id}`, { method: "PUT", headers: h2, body: JSON.stringify(v2Asset) })).status,
    ).toBe(200);
    expect((await request(`/files/${v1Asset.id}`, { headers: h2 })).status).toBe(200);
    expect((await request(`/files/${v2Asset.id}`, { headers: h1 })).status).toBe(200);

    synced.vakBytes.fill(0);
    rotated.vakBytes.fill(0);
    unwrappedVak.fill(0);
    synced.keys.clear();
    v2Keys.clear();
  } finally {
    dev1Ws.close(1000);
    dev2Ws.close(1000);
  }
}, 20000);

test("concurrent encrypted uploads share the final vault allowance across devices", async () => {
  const { synced, tokens } = await seedSyncedRotationAccount(generateRecoveryKey());
  const vaultId = synced.bundle.vaults[0].id;
  const key = requireValue(synced.keys.get(vaultId));
  const assets = await Promise.all(
    [1, 2].map((value) => encryptAttachment(key, vaultId, 1, new Uint8Array([value]))),
  );
  const scope = `file:vault:${vaultId}`;
  await db
    .prepare("INSERT INTO write_budgets VALUES (?, unixepoch()/3600, 268435456 - 8192, 268435456)")
    .bind(scope)
    .run();
  const upload = (index: number) =>
    request(`/files/${assets[index].id}`, {
      method: "PUT",
      headers: { Cookie: `__Host-veylo_session=${tokens[index]}` },
      body: JSON.stringify(assets[index]),
    });
  const results = await Promise.all([upload(0), upload(1)]);
  const winner = results.findIndex((response) => response.status === 200);
  expect(winner).toBeGreaterThanOrEqual(0);
  const loser = 1 - winner;
  expect(results[loser].status).toBe(429);
  expect(await results[loser].json()).toEqual({ error: "WRITE_BUDGET_EXCEEDED" });
  const bucket = await requireValue(runtime).getR2Bucket("FILES");
  expect((await bucket.list({ prefix: synced.bundle.id + "/" })).objects).toHaveLength(1);
  expect((await upload(winner)).status).toBe(200);
  await db.prepare("UPDATE write_budgets SET window = 0 WHERE scope = ?").bind(scope).run();
  expect((await upload(loser)).status).toBe(200);
  expect((await bucket.list({ prefix: synced.bundle.id + "/" })).objects).toHaveLength(2);
});

import * as v from "valibot";
import {
  loginOptionsResponseSchema,
  pullSchema,
  reauthOptionsResponseSchema,
} from "../packages/shared/src/index";
import {
  registerFixtureHooks,
  origin,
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
  workspaceChange,
  signedAssertion,
  authenticator,
} from "./security-audit.fixture";
import { workspaceJoinSchema } from "../packages/shared/src/requests";
import { requireValue } from "../tests/fixtures/required";
import { expect, spyOn, test } from "bun:test";
import { app } from "../apps/api/src/index";
import { D1AccountRepository } from "../packages/db/src/index";
import { tokenHash } from "../packages/auth/src/index";
import {
  encode,
  encryptItem,
  decryptItem,
  generateDeviceKeyPair,
  signDeviceProof,
  wrapVaultAccessKeyForDevice,
  wrapWorkspaceKey,
  unlockWorkspaces,
} from "../packages/crypto/src/index";
import { encryptedItem } from "../tests/fixtures/encrypted"; // Unfixed findings remain characterizations; SA-01 asserts rejection without persisted effects.
registerFixtureHooks();

async function prepareApprovalRaceInput(user: Awaited<ReturnType<typeof register>>) {
  const approverPair = await generateDeviceKeyPair(user.deviceId);
  await accounts.enrollDeviceKey(user.bundle.id, user.deviceId, {
    signPublicKey: approverPair.signPublicKey,
    encryptPublicKey: approverPair.encryptPublicKey,
    keyFingerprint: approverPair.fingerprint,
  });
  const pending = await addDevice(user.bundle.id, "pending");
  const pendingPair = await generateDeviceKeyPair(pending);
  await accounts.enrollDeviceKey(user.bundle.id, pending, {
    signPublicKey: pendingPair.signPublicKey,
    encryptPublicKey: pendingPair.encryptPublicKey,
    keyFingerprint: pendingPair.fingerprint,
  });
  const grant = await wrapVaultAccessKeyForDevice({
    vakBytes: new Uint8Array(32).fill(9),
    userId: user.bundle.id,
    approverDeviceId: user.deviceId,
    approverSignKey: approverPair.signPrivateKey,
    approverSignPublicKey: approverPair.signPublicKey,
    targetDeviceId: pending,
    targetSignPublicKey: pendingPair.signPublicKey,
    targetEncryptPublicKey: pendingPair.encryptPublicKey,
    accessKeyVersion: 1,
  });
  return {
    pending,
    body: { targetKeyFingerprint: pendingPair.fingerprint, expectedAccessKeyVersion: 1, grant },
  };
}

test.each(["revoke", "logout-all", "expire", "reauth"])(
  "SA-01: device approval rejects %s at persistence",
  async (loss) => {
    const user = await register();
    await addDevice(user.bundle.id, "approved");
    const { pending, body } = await prepareApprovalRaceInput(user);
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const gate = spyOn(D1AccountRepository.prototype, "approveDevice");
    const approveDevice = gate.getMockImplementation();
    if (!approveDevice) throw new Error("Missing device implementation"); // Schedule the race at the persistence boundary; execute every real authorization query.
    gate.mockImplementation(async function (this: D1AccountRepository, userId, id, input) {
      if (id === pending) {
        entered.resolve();
        await resume.promise;
      }
      return approveDevice.call(this, userId, id, input);
    });
    const response = app.request(
      await request(`/devices/${pending}/approve`, user.token, body),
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
          await request(`/devices/${pending}/approve`, user.token, body),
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
    const held = await candidateHoldBody(
      await request("/sync", user.token, { id: item.revisionId, baseVersion: 0, item }),
    );
    try {
      await loseAccess(user, loss);
    } finally {
      held.resume();
    }
    expect((await held.response).status).toBe(401);
    const saved = await db
      .prepare("SELECT ciphertext FROM sync_events WHERE item_id = ? ORDER BY version DESC LIMIT 1")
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
test.each(
  ["keys", "file", "workspace"].flatMap((target) =>
    ["revoke", "logout-all", "expire"].map((loss) => ({ target, loss })),
  ),
)("SA-01: $target rejects $loss during body reading", async ({ target, loss }) => {
  const user = await register();
  await addDevice(user.bundle.id, "approved");
  const write = await pendingWrite(user, target);
  const held = await candidateHoldBody(
    await request(write.path, user.token, write.body, "", write.method),
  );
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
    expect((await bucket.list({ prefix: `${user.bundle.id}/` })).objects).toHaveLength(0);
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
  const member = await register();
  const { workspace, body } = await workspaceChange(member, "join");
  const workspaceId = workspace.id;
  const { id, token, membershipId, keyVersion } = v.parse(workspaceJoinSchema, body);
  const wrappingKey = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, [
    "encrypt",
    "decrypt",
  ]);
  const keys = new Map([[member.bundle.vaults[0].id, wrappingKey]]);
  const access = await wrapWorkspaceKey(
    member.bundle,
    keys,
    workspaceId,
    crypto.getRandomValues(new Uint8Array(32)),
    undefined,
    membershipId,
  );
  expect(
    await accounts.joinWorkspace(member.bundle.id, id, await tokenHash(token), {
      membershipId,
      access,
      keyVersion,
    }),
  ).toBe(true);
  await unlockWorkspaces(keys, member.bundle, await accounts.listWorkspaces(member.bundle.id));
  const key = requireValue(keys.get(workspaceId));
  const valid = await encryptItem(key, workspaceId, 1, crypto.randomUUID(), {
    audit: "valid repair",
  });
  const forged = { ...valid, revisionId: crypto.randomUUID() };
  const push = (item: typeof valid, baseVersion: number) =>
    request("/sync", member.token, { id: item.revisionId, baseVersion, item }).then((req) =>
      app.fetch(req, env, { waitUntil() {}, passThroughOnException() {}, props: {} }),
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
  const history = v.parse(pullSchema, await response.json());
  expect(history.events.map((event) => event.item)).toEqual([forged, valid]);
  const failure = await decryptItem(key, history.events[0].item).catch((error: unknown) => error);
  expect(failure).toBeInstanceOf(DOMException);
  expect(await decryptItem(key, history.events[1].item)).toEqual({ audit: "valid repair" });
});
test.each(["login", "reauth"] as const)(
  "SA-03: %s rejects a signed assertion with another account's userHandle",
  async (purpose) => {
    const { pair, user } = await authenticator();
    const other = await register();
    const sessions = await accounts.listSessions(user.bundle.id);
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
    const assertion = await signedAssertion(pair, user.credentialId, optionsBody.challenge, {
      userHandle: encode(new TextEncoder().encode(other.bundle.id)),
    });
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
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "PASSKEY_INVALID" });
    expect(response.headers.get("Set-Cookie") ?? "").not.toContain("__Host-veylo_session=");
    expect((await accounts.passkey(user.credentialId))?.counter).toBe(0);
    expect(await accounts.listSessions(user.bundle.id)).toEqual(sessions);
    expect(await accounts.session(await tokenHash(user.token))).toEqual(session);
  },
);

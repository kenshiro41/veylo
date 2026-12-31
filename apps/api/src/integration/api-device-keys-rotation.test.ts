import { vi, expect, it } from "vite-plus/test";
import { vak, signedSelfGrant } from "./api-device-keys.fixture";
import {
  registerFixtureHooks,
  accounts,
  bundle,
  userId,
  deviceId,
  call,
  result,
  makeDeviceProof,
  generateDeviceKeyPair,
  wrapVaultAccessKeyForDevice,
} from "./api.fixture";

vi.mock("@veylo/db", async () => (await import("./api-mocks")).repositories);
vi.mock("@simplewebauthn/server", async () => (await import("./api-mocks")).webauthn);

registerFixtureHooks();

it("enforces complete signed device grants on /api/keys when rotating accessKeyVersion", async () => {
  const dev1 = await generateDeviceKeyPair(deviceId);
  const dev2Id = crypto.randomUUID();
  const dev2 = await generateDeviceKeyPair(dev2Id);
  accounts.deviceById.mockResolvedValue({
    id: deviceId,
    userId,
    status: "approved",
    signPublicKey: dev1.signPublicKey,
    encryptPublicKey: dev1.encryptPublicKey,
    keyFingerprint: dev1.fingerprint,
  });
  accounts.approvedDevicesWithKeys.mockResolvedValue([
    {
      id: deviceId,
      signPublicKey: dev1.signPublicKey,
      encryptPublicKey: dev1.encryptPublicKey,
      keyFingerprint: dev1.fingerprint,
    },
    {
      id: dev2Id,
      signPublicKey: dev2.signPublicKey,
      encryptPublicKey: dev2.encryptPublicKey,
      keyFingerprint: dev2.fingerprint,
    },
  ]);
  const g1 = await signedSelfGrant(dev1, 2);
  const g2 = await wrapVaultAccessKeyForDevice({
    vakBytes: vak,
    userId,
    approverDeviceId: deviceId,
    approverSignKey: dev1.signPrivateKey,
    approverSignPublicKey: dev1.signPublicKey,
    targetDeviceId: dev2Id,
    targetSignPublicKey: dev2.signPublicKey,
    targetEncryptPublicKey: dev2.encryptPublicKey,
    accessKeyVersion: 2,
  });
  const nextSyncedBundle = {
    ...bundle,
    kdf: null,
    passkeyAccess: {
      v: 1 as const,
      keyVersion: 2,
      recovery: bundle.vaults[0].recovery,
      credentials: [],
    },
  };
  const rotate = (grants: (typeof g1)[]) =>
    call("/keys", { bundle: nextSyncedBundle, baseVersion: 1, nextAccessKeyVersion: 2, grants });
  const current = {
    ...nextSyncedBundle,
    passkeyAccess: { ...nextSyncedBundle.passkeyAccess, keyVersion: 1 },
  };
  accounts.account.mockResolvedValue({
    id: userId,
    bundle: current,
    bundleVersion: 1,
    accessKeyVersion: 1,
  });
  const vault = current.vaults[0];
  expect(
    await result(
      await call("/keys", {
        bundle: { ...current, vaults: [{ ...vault, keyVersion: 2, previous: [vault] }] },
        baseVersion: 1,
      }),
    ),
  ).toStrictEqual({ status: 400, body: { error: "VAULT_IDENTITY_MISMATCH" } });
  accounts.deviceById.mockResolvedValueOnce(null);
  expect(await result(await rotate([g1]))).toStrictEqual({
    status: 403,
    body: { error: "DEVICE_KEY_MISMATCH" },
  });
  expect(await result(await rotate([g1]))).toStrictEqual({
    status: 409,
    body: { error: "KEY_CONFLICT" },
  });
  expect(accounts.updateKeys).not.toHaveBeenCalled();
  accounts.updateKeys.mockResolvedValueOnce({ bundleVersion: 2 });
  expect(await result(await rotate([g1, g2]))).toStrictEqual({ status: 200, body: { version: 2 } });
});

it("rejects unverified recoveryPublicKey, extra injected vaults, and invalid previous keyVersions on /keys and registration", async () => {
  const recoveryPublicKey = "R".repeat(43);
  accounts.account.mockResolvedValue({
    id: userId,
    bundle,
    bundleVersion: 1,
    recoveryPublicKey: null,
    accessKeyVersion: 1,
  });
  // Rejects recoveryPublicKey on POST /api/keys whether recoveryPublicKey is unset or already set
  expect((await call("/keys", { bundle, baseVersion: 1, recoveryPublicKey })).status).toBe(400);
  accounts.account.mockResolvedValue({
    id: userId,
    bundle,
    bundleVersion: 1,
    recoveryPublicKey,
    accessKeyVersion: 1,
  });
  expect(
    (await call("/keys", { bundle, baseVersion: 1, recoveryPublicKey: "S".repeat(43) })).status,
  ).toBe(400);
  expect((await call("/keys", { bundle, baseVersion: 1, recoveryPublicKey })).status).toBe(400);

  // Rejects extra injected vault ID on POST /api/keys
  const injectedVaultBundle = {
    ...bundle,
    vaults: [
      bundle.vaults[0],
      { ...bundle.vaults[0], id: crypto.randomUUID(), kind: "passwords" as const },
    ],
  };
  expect(
    await result(await call("/keys", { bundle: injectedVaultBundle, baseVersion: 1 })),
  ).toStrictEqual({
    status: 400,
    body: { error: "VAULT_IDENTITY_MISMATCH" },
  });

  // Rejects duplicate or out-of-range previous keyVersion on POST /api/keys
  const sameVersionPreviousBundle = {
    ...bundle,
    vaults: [
      {
        ...bundle.vaults[0],
        previous: [
          {
            keyVersion: bundle.vaults[0].keyVersion,
            master: bundle.vaults[0].master,
            recovery: bundle.vaults[0].recovery,
          },
        ],
      },
    ],
  };
  expect((await call("/keys", { bundle: sameVersionPreviousBundle, baseVersion: 1 })).status).toBe(
    400,
  );
  const duplicatePreviousBundle = {
    ...bundle,
    vaults: [
      {
        ...bundle.vaults[0],
        keyVersion: 2,
        previous: [
          {
            keyVersion: 1,
            master: bundle.vaults[0].master,
            recovery: bundle.vaults[0].recovery,
          },
          {
            keyVersion: 1,
            master: bundle.vaults[0].master,
            recovery: bundle.vaults[0].recovery,
          },
        ],
      },
    ],
  };
  expect((await call("/keys", { bundle: duplicatePreviousBundle, baseVersion: 1 })).status).toBe(
    400,
  );
  expect(accounts.updateKeys).not.toHaveBeenCalled();

  // Normal update without recoveryPublicKey succeeds
  accounts.updateKeys.mockResolvedValueOnce({ bundleVersion: 2 });
  expect(await result(await call("/keys", { bundle, baseVersion: 1 }))).toStrictEqual({
    status: 200,
    body: { version: 2 },
  });

  // Rejects invalid previous keyVersion during registration
  const { pair, deviceProof } = await makeDeviceProof("register", "reg-prev-ch");
  const deviceGrant = await signedSelfGrant(pair);
  accounts.consumeChallenge.mockResolvedValueOnce({
    challenge: "reg-prev-ch",
    purpose: "register",
    userId: null,
    sessionId: null,
    deviceId,
    expiresAt: Date.now() + 60_000,
  });
  const invalidRegBundle = {
    ...sameVersionPreviousBundle,
    kdf: null,
    passkeyAccess: { v: 1 as const, recovery: bundle.vaults[0].recovery, credentials: [] },
  };
  expect(
    (
      await call("/auth/register/verify", {
        response: {},
        bundle: invalidRegBundle,
        deviceProof,
        recoveryPublicKey,
        deviceGrant,
      })
    ).status,
  ).toBe(400);
  expect(accounts.register).not.toHaveBeenCalled();
});

it("accepts same-version device grants on a VAK bundle with an implicit version of 1", async () => {
  const pair = await generateDeviceKeyPair(deviceId);
  const grant = await signedSelfGrant(pair);
  const update = { baseVersion: 1, grants: [grant] };
  expect(await result(await call("/keys", { ...update, bundle }))).toStrictEqual({
    status: 400,
    body: { error: "VAULT_IDENTITY_MISMATCH" },
  });
  expect(accounts.updateKeys).not.toHaveBeenCalled();
  const syncedBundle = {
    ...bundle,
    kdf: null,
    passkeyAccess: { v: 1, recovery: bundle.vaults[0].recovery, credentials: [] },
  };
  accounts.account.mockResolvedValueOnce({
    id: userId,
    bundle: syncedBundle,
    bundleVersion: 1,
    recoveryPublicKey: null,
    accessKeyVersion: null,
  });
  const device = {
    id: deviceId,
    signPublicKey: pair.signPublicKey,
    encryptPublicKey: pair.encryptPublicKey,
    keyFingerprint: pair.fingerprint,
  };
  accounts.deviceById.mockResolvedValueOnce({ ...device, userId, status: "approved" });
  accounts.approvedDevicesWithKeys.mockResolvedValueOnce([device]);
  accounts.updateKeys.mockResolvedValueOnce({ bundleVersion: 2 });
  expect(await result(await call("/keys", { ...update, bundle: syncedBundle }))).toStrictEqual({
    status: 200,
    body: { version: 2 },
  });
});

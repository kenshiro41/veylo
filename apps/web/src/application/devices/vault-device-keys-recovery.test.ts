import * as v from "valibot";
import { expect, it, vi } from "vite-plus/test";
import { currentDb, registerFixtureHooks, passkey } from "@/application/account/vault-auth.fixture";
import { loadPage, snapshotPage } from "@/application/pages/page-crdt.client";
import { encryptPage } from "@/application/sync/vault-stream.client";
import {
  checkApproval,
  confirmDeviceApproval,
  connect,
  lockVault,
  openVault,
  recoverDevice,
  revokePasskey,
  unlockWithPasskey,
  useVault,
} from "@/application/vault.client";
import { createItem } from "@veylo/core";
import {
  deriveRecoveryAuthKeyPair,
  generateRecoveryKey,
  setupSyncedVault,
  unlockWithAccessKey,
  verifyRecoverySignature,
} from "@veylo/crypto";
import {
  type DeviceKeyGrant,
  deviceKeyGrantSchema,
  deviceProofSchema,
  deviceRecoveryTranscript,
  type KeyBundle,
  type SyncEvent,
  recordSchema,
  requireValue,
} from "@veylo/shared";
import { syncPullResponse } from "../../../../../tests/fixtures/encrypted";
import { jsonBody, routeFetch } from "../../../../../tests/fixtures/http";

vi.mock(
  "@simplewebauthn/browser",
  async () => (await import("@/application/account/passkey-mock")).webauthn,
);

registerFixtureHooks({ seedVault: false });

async function makeEncryptedSyncedNote(bundle: KeyBundle, vakBytes: Uint8Array, title: string) {
  const keys = await unlockWithAccessKey(bundle, vakBytes);
  const vault = bundle.vaults[0];
  const item = { ...createItem(), title };
  const doc = loadPage(item, item.id);
  const encrypted = await encryptPage(
    requireValue(keys.get(vault.id)),
    { vaultId: vault.id, keyVersion: vault.keyVersion, id: item.id, deleted: false },
    snapshotPage(doc),
  );
  doc.doc.destroy();
  keys.clear();
  return { item, encrypted };
}

function stubOptionsAndHandlersFetch(
  handlers: Map<string, (init?: RequestInit) => Response>,
  getOptions: () => Record<string, unknown>,
) {
  const options = () => Response.json(getOptions());
  vi.stubGlobal(
    "fetch",
    routeFetch(
      {
        "/api/auth/register/options": options,
        "/api/auth/login/options": options,
        "/api/auth/reauth/options": options,
        "/api/devices/grant/options": options,
        "/api/devices/recover/options": options,
      },
      (path, init) =>
        handlers.get(path)?.(init) ?? Response.json({ events: [], cursor: 0, more: false }),
    ),
  );
}

function createOnce403RecoverOptionsHandler(
  getActiveDevId: () => string,
  onFirstRequireReauth: () => void,
) {
  return vi
    .fn<() => Response>(() => Response.json({ challenge: "rec-ch-2", deviceId: getActiveDevId() }))
    .mockImplementationOnce(() => {
      onFirstRequireReauth();
      return Response.json({ error: "REAUTH_REQUIRED" }, { status: 403 });
    });
}

function createOnce503SelfGrantHandler(onGrant: (grant: DeviceKeyGrant) => void) {
  return vi
    .fn<(init?: RequestInit) => Response>((init) => {
      onGrant(v.parse(deviceKeyGrantSchema, jsonBody(init).grant));
      return Response.json({ ok: true });
    })
    .mockReturnValueOnce(Response.json({ error: "SERVER_BUSY" }, { status: 503 }));
}

function stubLoginOptionsAndHandlersFetch(
  handlers: Map<string, (init?: RequestInit) => Response>,
  getActiveDevId: () => string,
  events: SyncEvent[],
) {
  vi.stubGlobal(
    "fetch",
    routeFetch(
      {
        "/api/auth/login/options": () =>
          Response.json({ challenge: "login-ch", deviceId: getActiveDevId() }),
      },
      (path, init) => handlers.get(path)?.(init) ?? syncPullResponse(path, events),
    ),
  );
}

function stubUnconfirmedApprovedLoginFetch(
  devId: string,
  bundle: KeyBundle,
  isApproved: () => boolean,
) {
  const session = () =>
    Response.json({
      userId: bundle.id,
      deviceId: devId,
      approved: isApproved(),
      hasGrant: true,
    });
  vi.stubGlobal(
    "fetch",
    routeFetch(
      {
        "/api/auth/login/options": () => Response.json({ challenge: "login-ch", deviceId: devId }),
        "/api/auth/login/verify": session,
        "/api/me": session,
        "/api/keys": () => Response.json({ bundle, version: 1 }),
        "/api/workspaces": () => Response.json([]),
        "/api/devices/grant/options": () =>
          Response.json({ error: "REAUTH_REQUIRED" }, { status: 403 }),
      },
      (path) => syncPullResponse(path, []),
    ),
  );
}

it("recovers a pending device after losing all devices and keeps independent passkey sessions on revoke", async () => {
  const recovery = generateRecoveryKey();
  const synced = await setupSyncedVault(recovery);
  const pendingDeviceId = crypto.randomUUID();
  let approved = false;
  let storedGrant: DeviceKeyGrant | undefined;

  const handlers = new Map<string, (init?: RequestInit) => Response>([
    ["/api/auth/login/verify", () => me()],
    ["/api/me", () => me()],
    [
      "/api/devices/recover/verify",
      () => {
        approved = true;
        return Response.json({ approved: true, revokedOtherDevices: true });
      },
    ],
    [
      "/api/devices/grant/self",
      (init) => {
        storedGrant = v.parse(deviceKeyGrantSchema, jsonBody(init).grant);
        return Response.json({ ok: true });
      },
    ],
    ["/api/keys", () => Response.json({ bundle: synced.bundle, version: 1 })],
    ["/api/workspaces", () => Response.json([])],
    ["/api/auth/reauth/verify", () => Response.json({ ok: true })],
    ["/api/auth/passkeys/other/revoke", () => Response.json({ ok: true, sessionEnded: false })],
  ]);
  const me = () =>
    Response.json({
      userId: synced.bundle.id,
      deviceId: pendingDeviceId,
      approved,
      hasRecoveryKey: true,
      hasGrant: Boolean(storedGrant),
    });

  stubOptionsAndHandlersFetch(handlers, () => ({ challenge: "ch-rec", deviceId: pendingDeviceId }));

  await connect("login");
  expect(useVault.getState().session?.approved).toBe(false);
  await recoverDevice(recovery, true);
  expect(useVault.getState()).toMatchObject({ phase: "open", session: { approved: true } });
  expect(storedGrant?.targetDeviceId).toBe(pendingDeviceId);

  await revokePasskey("other");
  expect(useVault.getState().phase).toBe("open");
});

it("retries REAUTH_REQUIRED on recoverDevice, commits deviceIdentity, pulls notes, and persists self-grant after interrupted recovery", async () => {
  const recovery = generateRecoveryKey();
  const synced = await setupSyncedVault(recovery);
  const { item: remoteNote, encrypted } = await makeEncryptedSyncedNote(
    synced.bundle,
    synced.vakBytes,
    "Recovery Synced Note",
  );
  synced.vakBytes.fill(0);
  synced.keys.clear();

  const initialDevId = crypto.randomUUID();
  const replacementDevId = crypto.randomUUID();
  let activeDevId = initialDevId;
  let approved = false;
  let storedGrant: DeviceKeyGrant | undefined;
  let lastVerifyPayload: Record<string, unknown> | undefined;
  const events: SyncEvent[] = [
    { item: encrypted, mutationId: encrypted.revisionId, version: 1, cursor: 1 },
  ];

  const meResponse = () =>
    Response.json({
      userId: synced.bundle.id,
      deviceId: activeDevId,
      approved,
      deviceKeyEnrolled: true,
      hasGrant: Boolean(storedGrant),
      hasRecoveryKey: true,
    });

  const handlers = new Map<string, (init?: RequestInit) => Response>([
    ["/api/auth/login/verify", () => meResponse()],
    [
      "/api/auth/reauth/options",
      () => Response.json({ challenge: "reauth-ch", deviceId: activeDevId }),
    ],
    ["/api/auth/reauth/verify", () => Response.json({ ok: true })],
    ["/api/me", () => meResponse()],
    [
      "/api/devices/recover/options",
      createOnce403RecoverOptionsHandler(
        () => activeDevId,
        () => {
          activeDevId = replacementDevId;
        },
      ),
    ],
    [
      "/api/devices/recover/verify",
      (init) => {
        lastVerifyPayload = jsonBody(init);
        approved = true;
        return Response.json({
          approved: true,
          revokedOtherDevices: Boolean(lastVerifyPayload.revokeOtherDevices),
        });
      },
    ],
    [
      "/api/devices/grant/self",
      createOnce503SelfGrantHandler((grant) => {
        storedGrant = grant;
      }),
    ],
    [
      "/api/devices/grant/options",
      () => Response.json({ challenge: "g-ch", deviceId: activeDevId }),
    ],
    [
      "/api/devices/grant/claim",
      () => {
        const grant = requireValue(storedGrant);
        const identity = v.parse(recordSchema, lastVerifyPayload?.deviceProof);
        return Response.json({
          grant,
          approverSignPublicKey: String(identity.signPublicKey),
          recoveryPublicKey: null,
          targetSignPublicKey: String(identity.signPublicKey),
          targetEncryptPublicKey: String(identity.encryptPublicKey),
        });
      },
    ],
    ["/api/keys", () => Response.json({ bundle: synced.bundle, version: 1 })],
    ["/api/workspaces", () => Response.json([])],
  ]);

  stubLoginOptionsAndHandlersFetch(handlers, () => activeDevId, events);

  // 1. Wrong recovery key formats and wrong 43-char recovery key fail before approving
  await connect("login");
  expect(useVault.getState().session?.approved).toBe(false);
  await expect(recoverDevice("not-a-valid-key")).rejects.toThrow("復旧キーの形式");
  expect(useVault.getState().session?.approved).toBe(false);

  // 2. Stale reauth triggers loginWithPasskey retry, updates deviceId, commits identity, opens, and syncs note even when grant/self fails
  await recoverDevice(recovery, false);
  expect(lastVerifyPayload?.revokeOtherDevices).toBe(false);
  expect(useVault.getState()).toMatchObject({
    phase: "open",
    session: { deviceId: replacementDevId, approved: true, hasGrant: false },
  });
  const committed = v.parse(recordSchema, (await currentDb().meta.get("deviceIdentity"))?.value);
  expect(committed.deviceId).toBe(replacementDevId);
  await expect
    .poll(() => useVault.getState().items.some((entry) => entry.id === remoteNote.id))
    .toBe(true);

  const recoveryAuth = await deriveRecoveryAuthKeyPair(recovery, synced.bundle.id);
  const proof = v.parse(deviceProofSchema, lastVerifyPayload?.deviceProof);
  expect(
    await verifyRecoverySignature(
      recoveryAuth.publicKey,
      String(lastVerifyPayload?.recoverySignature),
      deviceRecoveryTranscript({
        challenge: "rec-ch-2",
        userId: synced.bundle.id,
        deviceId: replacementDevId,
        signPublicKey: proof.signPublicKey,
        encryptPublicKey: proof.encryptPublicKey,
        revokeOtherDevices: false,
      }),
    ),
  ).toBe(true);

  // 3. Offline recovery unlock does not call grant/self; online recovery unlock re-issues self-grant so non-PRF unlock works afterwards
  await lockVault();
  const offlineSpy = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
  await openVault(recovery);
  expect(useVault.getState().phase).toBe("open");
  expect(storedGrant).toBeUndefined();
  offlineSpy.mockRestore();

  await lockVault();
  await openVault(recovery);
  expect(storedGrant?.targetDeviceId).toBe(replacementDevId);
  expect(useVault.getState().session?.hasGrant).toBe(true);

  await lockVault();
  await unlockWithPasskey();
  expect(useVault.getState().phase).toBe("open");
  expect(useVault.getState().items.some((entry) => entry.title === remoteNote.title)).toBe(true);
});

it("keeps server-approved vault locked without user-provided confirmation", async () => {
  const recovery = generateRecoveryKey();
  const synced = await setupSyncedVault(recovery);
  synced.vakBytes.fill(0);
  synced.keys.clear();

  const devId = crypto.randomUUID();
  let approved = false;
  stubUnconfirmedApprovedLoginFetch(devId, synced.bundle, () => approved);

  passkey.authentication.mockResolvedValueOnce({ id: "cred-1", clientExtensionResults: {} });
  await connect("login");
  expect(useVault.getState()).toMatchObject({ phase: "setup", session: { approved: false } });

  approved = true;
  await expect(checkApproval()).resolves.toBe(true);
  expect(useVault.getState()).toMatchObject({
    phase: "locked",
    error: "",
    approvalNotice: "承認済み端末から受け取った承認確認情報を入力してください",
  });
  await expect(unlockWithPasskey()).rejects.toThrow("承認確認情報");
  await expect(confirmDeviceApproval("")).rejects.toThrow("承認確認情報");
  expect(await currentDb().bundle()).toBeUndefined();
});

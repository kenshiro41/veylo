import * as v from "valibot";
import { expect, it, vi } from "vite-plus/test";
import { currentDb, registerFixtureHooks, passkey } from "@/application/account/vault-auth.fixture";
import { loadDeviceIdentity } from "@/application/devices/device-identity.client";
import { type RotationRecipients } from "@/application/devices/device-rotation.client";
import {
  devicePin,
  loadDeviceTrust,
  saveDevicePin,
} from "@/application/devices/device-trust.client";
import { editPage, loadPage, snapshotPage } from "@/application/pages/page-crdt.client";
import { encryptPage } from "@/application/sync/vault-stream.client";
import {
  addPasskey,
  attachmentUrl,
  backup,
  closeAccountStore,
  connect,
  createSyncedVault,
  createWorkspace,
  history,
  joinWorkspace,
  lockVault,
  openAccountStore,
  openVault,
  registerRecoveryKey,
  renameWorkspace,
  rotate,
  rotationRecipients,
  save,
  switchWorkspace,
  syncNow,
  uploadAttachment,
  useVault,
} from "@/application/vault.client";
import { createItem, itemSchema, type Item } from "@veylo/core";
import {
  decryptItem,
  deriveRecoveryAuthKeyPair,
  encryptAttachment,
  generateDeviceKeyPair,
  generateRecoveryKey,
  itemKey,
  setupSyncedVault,
  unlockWithAccessKey,
  unwrapAccessKeyWithRecovery,
  verifyBackup,
} from "@veylo/crypto";
import {
  deviceKeyGrantSchema,
  type KeyBundle,
  type SyncEvent,
  type Workspace,
  mutationSchema,
  keyBundleSchema,
  recordSchema,
  requireValue,
} from "@veylo/shared";
import { deleteAllAccountStores, registerAccount } from "@veylo/storage";
import { syncPullResponse } from "../../../../../tests/fixtures/encrypted";
import { jsonBody, routeFetch, type FetchRouteHandler } from "../../../../../tests/fixtures/http";
import type { CloudStubState } from "./vault-device-keys-cloud.fixture";
import { createCloudStub, emptyCloudState } from "./vault-device-keys-cloud.fixture";
import { regOptions, prfPasskey, deviceRow } from "./vault-device-keys.fixture";

vi.mock(
  "@simplewebauthn/browser",
  async () => (await import("@/application/account/passkey-mock")).webauthn,
);

registerFixtureHooks({ seedVault: false });

async function resetToSetup() {
  await lockVault();
  closeAccountStore();
  await deleteAllAccountStores();
  useVault.reset({
    phase: "setup",
    bundle: undefined,
    accountId: undefined,
    deviceFingerprint: undefined,
  });
}

async function createOfflineDevice2Snapshot(params: {
  v1Bundle: KeyBundle;
  recovery: string;
  pageA: Item;
  v1Att1Id: string;
  pair2: Awaited<ReturnType<typeof generateDeviceKeyPair>>;
  pair1: Awaited<ReturnType<typeof generateDeviceKeyPair>>;
  workspaces: Workspace[];
}) {
  const { v1Bundle, recovery, pageA, v1Att1Id, pair2, pair1, workspaces } = params;
  const personalVaultId = v1Bundle.vaults[0].id;
  const vak = await unwrapAccessKeyWithRecovery(v1Bundle, recovery);
  const v1Keys = await unlockWithAccessKey(v1Bundle, vak);
  vak.fill(0);
  try {
    const v1Key = requireValue(v1Keys.get(personalVaultId));
    const baseRow = requireValue(await currentDb().items.get(pageA.id));
    const baseRaw = await decryptItem(v1Key, baseRow.item);
    const baseValue = v.parse(itemSchema, baseRaw);
    const doc = loadPage(baseRaw, baseRow.item.revisionId);
    editPage(doc, { ...baseValue, tags: ["dev2-offline"] }, baseValue);
    const encryptedOffline = await encryptPage(
      v1Key,
      { vaultId: personalVaultId, keyVersion: 1, id: pageA.id, deleted: false },
      snapshotPage(doc),
    );
    doc.doc.destroy();
    const offlineAtt = await encryptAttachment(
      v1Key,
      personalVaultId,
      1,
      new Uint8Array([9, 8, 7]),
    );
    const v1Att1 = requireValue(await currentDb().attachments.get(v1Att1Id));
    await resetToSetup();
    const v2Store = await openAccountStore(v1Bundle.id);
    registerAccount(v1Bundle.id, "cloud", true);
    await v2Store.meta.put({ key: "bundle", value: v1Bundle });
    await v2Store.meta.put({ key: "userId", value: v1Bundle.id });
    await v2Store.meta.put({ key: "keyVersion", value: 1 });
    await v2Store.meta.put({ key: "deviceIdentity", value: pair2 });
    await saveDevicePin(v2Store, v1Bundle.id, devicePin(pair1));
    await currentDb().meta.put({ key: "workspaces", value: workspaces });
    await currentDb().items.put({
      id: pageA.id,
      item: encryptedOffline,
      version: baseRow.version,
      localOrder: baseRow.localOrder,
    });
    await currentDb().queue.put({
      id: encryptedOffline.revisionId,
      baseVersion: baseRow.version,
      item: encryptedOffline,
    });
    await currentDb().attachments.put(v1Att1);
    await currentDb().attachments.put({ id: offlineAtt.id, asset: offlineAtt, uploaded: 0 });
    return { v1Row: baseRow, offlineAttId: offlineAtt.id };
  } finally {
    v1Keys.clear();
  }
}

async function syncStrandedAttachmentFromWorkspace(
  state: CloudStubState,
  recovery: string,
  sharedWsId: string,
  personalVaultId: string,
) {
  await switchWorkspace(sharedWsId);
  const vak = await unwrapAccessKeyWithRecovery(state.bundle, recovery);
  const extraKeys = await unlockWithAccessKey(state.bundle, vak);
  vak.fill(0);
  const stranded = await encryptAttachment(
    itemKey(extraKeys, { vaultId: personalVaultId, keyVersion: 1 }),
    personalVaultId,
    1,
    new Uint8Array([4, 4, 4]),
  );
  extraKeys.clear();
  await currentDb().attachments.put({ id: stranded.id, asset: stranded, uploaded: 0 });
  await syncNow();
  expect((await currentDb().attachments.get(stranded.id))?.uploaded).toBe(1);
  expect((await currentDb().attachments.get(stranded.id))?.asset.keyVersion).toBe(2);
}

async function verifyDevice2CatchUp(params: {
  state: CloudStubState;
  dev2: string;
  v1Bundle: KeyBundle;
  recovery: string;
  pageA: Item;
  att1Ref: string;
  att2Ref: string;
  offlineAttId: string;
}) {
  const { state, dev2, v1Bundle, recovery, pageA, att1Ref, att2Ref, offlineAttId } = params;
  state.activeDeviceId = dev2;
  useVault.setState({ session: { userId: v1Bundle.id, deviceId: dev2, approved: true } });
  await openVault(recovery);
  await syncNow();
  expect(useVault.getState().phase).toBe("locked");
  expect(await currentDb().queue.count()).toBe(1);

  const prf2NotInV2 = await prfPasskey("cred-dev2-not-in-v2");
  passkey.authentication.mockResolvedValueOnce(prf2NotInV2.assertion);
  await connect("login");
  expect(useVault.getState().phase).toBe("open");
  await syncNow();

  expect(await currentDb().queue.count()).toBe(0);
  expect(await currentDb().conflicts.count()).toBe(0);
  expect((await currentDb().items.get(pageA.id))?.item.keyVersion).toBe(2);
  expect((await currentDb().attachments.get(offlineAttId))?.uploaded).toBe(1);
  expect((await currentDb().attachments.get(offlineAttId))?.asset.keyVersion).toBe(2);
  expect(await (await fetch(await attachmentUrl(att1Ref))).text()).toBe("v1-uploaded");
  expect(await (await fetch(await attachmentUrl(att2Ref))).text()).toBe("v1-pending");
  expect(
    await (await fetch(await attachmentUrl(`veylo-file:${offlineAttId}`))).arrayBuffer(),
  ).toStrictEqual(new Uint8Array([9, 8, 7]).buffer);
  const syncedPage = requireValue(useVault.getState().items.find((i) => i.id === pageA.id));
  const blocksText = JSON.stringify(syncedPage.blocks);
  expect(blocksText).toContain("Dev1 after rotate");
  expect(syncedPage.tags).toContain("dev2-offline");
}

function failBundleSave(_changes: unknown, key: unknown) {
  if (key === "bundle") throw new DOMException("disk full", "QuotaExceededError");
}

function currentBundleIdOr(fallback: string) {
  return useVault.getState().bundle?.id ?? fallback;
}

function stubRotateVakFetch(config: {
  dev1: string;
  routes: Map<string, (init?: RequestInit) => Promise<Response> | Response>;
  events: SyncEvent[];
  getBundle: () => KeyBundle;
  setBundle: (next: KeyBundle) => void;
  getVersion: () => number;
  bumpVersion: () => number;
  onRotatePayload: (payload: Record<string, unknown>) => void;
}) {
  const options = () => Response.json(regOptions(config.dev1));
  vi.stubGlobal(
    "fetch",
    routeFetch(
      {
        "/api/auth/register/options": options,
        "/api/auth/login/options": options,
        "/api/auth/reauth/options": options,
        "/api/account/recovery-key/options": options,
        "/api/auth/passkeys/options": options,
        "POST /api/keys": (_path, init) => {
          const payload = jsonBody(init);
          config.onRotatePayload(payload);
          config.setBundle(v.parse(keyBundleSchema, payload.bundle));
          return Response.json({ version: config.bumpVersion() });
        },
        "GET /api/keys": () =>
          Response.json({ bundle: config.getBundle(), version: config.getVersion() }),
        "POST /api/sync": (_path, init) => {
          const mutation = v.parse(mutationSchema, jsonBody(init));
          const event = {
            item: mutation.item,
            mutationId: mutation.id,
            version: mutation.baseVersion + 1,
            cursor: config.events.length + 1,
          };
          config.events.push(event);
          return Response.json(event);
        },
      },
      (path, init) => config.routes.get(path)?.(init) ?? syncPullResponse(path, config.events),
    ),
  );
}

async function resolveRecipients(confirmation?: RotationRecipients) {
  return confirmation ?? (await rotationRecipients());
}

function calledEcdhDeriveBits(deriveBits: { mock: { calls: unknown[][] } }) {
  return deriveBits.mock.calls.some(([algorithm]) => {
    if (typeof algorithm === "string") return algorithm === "ECDH";
    return (
      typeof algorithm === "object" &&
      algorithm !== null &&
      Reflect.get(algorithm, "name") === "ECDH"
    );
  });
}

function calledKeysPost(fetchStub: { mock: { calls: [string, RequestInit?][] } }) {
  return fetchStub.mock.calls.some(
    ([path, init]) => path === "/api/keys" && init?.method === "POST",
  );
}

function stubBlockedSyncBeforeRotateFetch(
  baseFetch: ReturnType<typeof createCloudStub>,
  blockedSync: Promise<void>,
) {
  let pullStarted = false;
  let rotateCallsBeforeSyncEnds = 0;
  let onRotateBeforeSync = () => {
    rotateCallsBeforeSyncEnds++;
  };
  const syncPull = vi
    .fn<FetchRouteHandler>((path, init) => baseFetch(path, init))
    .mockImplementationOnce(async (path, init) => {
      pullStarted = true;
      await blockedSync;
      onRotateBeforeSync = () => {};
      return baseFetch(path, init);
    });
  vi.stubGlobal(
    "fetch",
    routeFetch(
      {
        "GET /api/sync": (path, init) => syncPull(path, init),
        "POST /api/keys": (path, init) => {
          onRotateBeforeSync();
          return baseFetch(path, init);
        },
      },
      (path, init) => baseFetch(path, init),
    ),
  );
  return {
    hasPullStarted: () => pullStarted,
    getRotateCallsBeforeSyncEnds: () => rotateCallsBeforeSyncEnds,
  };
}

it("rotates synced VAK with grants across remaining devices, registers legacy recovery pubkey, and rejects own workspace invite", async () => {
  const recovery = generateRecoveryKey();
  const synced = await setupSyncedVault(recovery);
  const dev1 = crypto.randomUUID();
  const dev2 = crypto.randomUUID();
  const pair2 = await generateDeviceKeyPair(dev2);
  let remoteBundle = synced.bundle;
  let remoteVersion = 1;
  const events: SyncEvent[] = [];
  let rotatePayload: Record<string, unknown> | undefined;
  let recoveryRegPayload: Record<string, unknown> | undefined;

  const listDevices = async () => {
    const stored1 = v.parse(recordSchema, (await currentDb().meta.get("deviceIdentity"))?.value);
    return Response.json([
      {
        id: dev1,
        name: "Dev 1",
        status: "approved",
        createdAt: 1,
        lastSeenAt: 1,
        signPublicKey: String(stored1.signPublicKey),
        encryptPublicKey: String(stored1.encryptPublicKey),
        keyFingerprint: String(stored1.fingerprint),
      },
      {
        id: dev2,
        name: "Dev 2",
        status: "approved",
        createdAt: 1,
        lastSeenAt: 1,
        signPublicKey: pair2.signPublicKey,
        encryptPublicKey: pair2.encryptPublicKey,
        keyFingerprint: pair2.fingerprint,
      },
    ]);
  };

  const routes = new Map<string, (init?: RequestInit) => Promise<Response> | Response>([
    [
      "/api/auth/register/verify",
      (init) => {
        remoteBundle = v.parse(keyBundleSchema, jsonBody(init).bundle);
        return Response.json({ userId: remoteBundle.id, deviceId: dev1, approved: true });
      },
    ],
    ["/api/auth/reauth/verify", () => Response.json({ ok: true })],
    [
      "/api/account/recovery-key/verify",
      (init) => {
        recoveryRegPayload = jsonBody(init);
        return Response.json({ ok: true });
      },
    ],
    ["/api/devices/grant/self", () => Response.json({ ok: true })],
    [
      "/api/me",
      () =>
        Response.json({
          userId: currentBundleIdOr(remoteBundle.id),
          deviceId: dev1,
          approved: true,
          hasRecoveryKey: true,
          hasGrant: true,
        }),
    ],
    ["/api/devices", listDevices],
    [
      "/api/workspaces/invitations/preview",
      () =>
        Response.json({
          id: crypto.randomUUID(),
          ownerId: useVault.getState().bundle?.id,
          metadata: null,
          keyVersion: 1,
          encryptedKey: { v: 1, iv: "A".repeat(16), data: "A".repeat(64) },
        }),
    ],
    ["/api/workspaces", () => Response.json([])],
  ]);

  stubRotateVakFetch({
    dev1,
    routes,
    events,
    getBundle: () => remoteBundle,
    setBundle: (next) => {
      remoteBundle = next;
    },
    getVersion: () => remoteVersion,
    bumpVersion: () => ++remoteVersion,
    onRotatePayload: (payload) => {
      rotatePayload = payload;
    },
  });

  await createSyncedVault(recovery);
  const currentBundle = requireValue(useVault.getState().bundle);
  await registerRecoveryKey(recovery);
  expect(recoveryRegPayload?.recoveryPublicKey).toBe(
    (await deriveRecoveryAuthKeyPair(recovery, currentBundle.id)).publicKey,
  );
  await saveDevicePin(currentDb(), currentBundle.id, devicePin(pair2));
  await rotate(currentBundle.vaults[0].id, recovery, await rotationRecipients());
  expect(rotatePayload?.nextAccessKeyVersion).toBe(2);
  const grants = v.parse(v.array(deviceKeyGrantSchema), rotatePayload?.grants);
  expect(grants.map((g) => g.targetDeviceId)).toStrictEqual([dev1, dev2]);
  await expect(
    joinWorkspace(`${crypto.randomUUID()}.${"A".repeat(43)}.${"B".repeat(43)}`),
  ).rejects.toThrow("あなたが所有するワークスペース");
  passkey.registration.mockResolvedValueOnce({ id: "spare-no-prf", clientExtensionResults: {} });
  expect(requireValue(grants.at(0)).accessKeyVersion).toBe(2);
  await addPasskey(undefined, "Hardware key");
});

it("stops rotation before wrapping grants when the approved device list differs from the local confirmation", async () => {
  const dev1 = crypto.randomUUID();
  const dev2 = crypto.randomUUID();
  const peer = await generateDeviceKeyPair(dev2);
  const differentPeer = await generateDeviceKeyPair(dev2);
  const recovery = generateRecoveryKey();
  const state = emptyCloudState(dev1);
  const fetchStub = createCloudStub(state);
  vi.stubGlobal("fetch", fetchStub);
  await createSyncedVault(recovery);
  const self = deviceRow(
    dev1,
    "Dev1",
    "approved",
    requireValue(await loadDeviceIdentity(currentDb())),
  );
  const approvedPeer = deviceRow(dev2, "Dev2", "approved", peer);
  state.devices = [self, approvedPeer];
  const vaultId = state.bundle.vaults[0].id;
  const deriveBits = vi.spyOn(crypto.subtle, "deriveBits");
  const rejected = async (confirmation?: RotationRecipients) => {
    deriveBits.mockClear();
    fetchStub.mockClear();
    await expect(rotate(vaultId, recovery, await resolveRecipients(confirmation))).rejects.toThrow(
      "配布先が一致しません",
    );
    expect(calledEcdhDeriveBits(deriveBits)).toBe(false);
    expect(calledKeysPost(fetchStub)).toBe(false);
    expect((await currentDb().bundle())?.passkeyAccess?.keyVersion).toBe(1);
    await openVault(recovery);
  };

  await expect(rotate(vaultId, recovery)).rejects.toThrow("配布先を確認してください");
  await rejected();
  const beforePin = await rotationRecipients();
  await saveDevicePin(currentDb(), state.bundle.id, devicePin(peer));
  await rejected(beforePin);
  for (const devices of [
    [self, deviceRow(dev2, "Dev2", "approved", differentPeer)],
    [self, approvedPeer, approvedPeer],
    [self],
    [self, deviceRow(dev2, "Dev2", "revoked", peer)],
    [self, approvedPeer],
  ]) {
    state.devices = devices;
    await rejected();
  }
  expect((await loadDeviceTrust(currentDb(), state.bundle.id)).revoked).toStrictEqual([dev2]);
});

it("asks the user to revoke devices when the current recipient count exceeds the grant limit", async () => {
  const deviceId = crypto.randomUUID();
  const recovery = generateRecoveryKey();
  const state = emptyCloudState(deviceId);
  const fetchStub = createCloudStub(state);
  vi.stubGlobal("fetch", fetchStub);
  await createSyncedVault(recovery);
  const identity = requireValue(await loadDeviceIdentity(currentDb()));
  const peers = await Promise.all(
    Array.from({ length: 64 }, () => generateDeviceKeyPair(crypto.randomUUID())),
  );
  state.devices = [
    deviceRow(deviceId, "This device", "approved", identity),
    ...peers.map((peer) => deviceRow(peer.deviceId, "Other device", "approved", peer)),
  ];
  const confirmation = await rotationRecipients();
  const bundle = structuredClone(state.bundle);
  const grants = new Map(state.grants);
  const deriveBits = vi.spyOn(crypto.subtle, "deriveBits");
  fetchStub.mockClear();

  await expect(rotate(bundle.vaults[0].id, recovery, confirmation)).rejects.toThrow(
    "鍵を配布できる承認済み端末は64台までです。「アカウントと端末」で不要な端末を失効し、配布先を確認し直してください",
  );
  expect(calledEcdhDeriveBits(deriveBits)).toBe(false);
  expect(calledKeysPost(fetchStub)).toBe(false);
  expect(await currentDb().bundle()).toStrictEqual(bundle);
  expect(state.bundle).toStrictEqual(bundle);
  expect(state.version).toBe(1);
  expect(state.grants).toStrictEqual(grants);
});

it("rotates synced VAK+VMK across devices, upgrades attachments/outbox, and opens Device 2 via grant fallback", async () => {
  const dev1 = crypto.randomUUID();
  const dev2 = crypto.randomUUID();
  const dev3Revoked = crypto.randomUUID();
  const pair2 = await generateDeviceKeyPair(dev2);
  const pair3 = await generateDeviceKeyPair(dev3Revoked);
  const recovery = generateRecoveryKey();
  const state = emptyCloudState(dev1);
  vi.stubGlobal("fetch", createCloudStub(state));

  const prf1 = await prfPasskey("registration-response");
  passkey.authentication.mockResolvedValue(prf1.assertion);
  await createSyncedVault(recovery);
  const pair1 = requireValue(await loadDeviceIdentity(currentDb()));
  state.devices = [
    deviceRow(dev1, "Dev1", "approved", pair1),
    deviceRow(dev2, "Dev2", "approved", pair2),
    deviceRow(dev3Revoked, "Dev3", "revoked", pair3),
  ];
  await saveDevicePin(currentDb(), state.bundle.id, devicePin(pair2));

  const pageA = { ...createItem(), title: "Shared Secret v1" };
  await save(pageA);
  const att1Ref = await uploadAttachment(new File(["v1-uploaded"], "a1.bin"), pageA);
  await syncNow();
  const att1Id = att1Ref.slice("veylo-file:".length);
  const v1Bundle = state.bundle;
  const v1BaseItem = requireValue(await currentDb().items.get(pageA.id));

  await renameWorkspace("Personal Renamed");
  await createWorkspace("Team Shared");
  const sharedWsId = requireValue(state.workspaces.find((w) => w.access)).id;
  const personalVaultId = state.bundle.vaults[0].id;
  await switchWorkspace(personalVaultId);
  await syncNow();
  const att2Ref = await uploadAttachment(new File(["v1-pending"], "a2.bin"), pageA);

  await rotate(personalVaultId, recovery, await rotationRecipients());
  expect(state.grants.get(dev1)?.accessKeyVersion).toBe(2);
  expect(state.grants.get(dev2)?.accessKeyVersion).toBe(2);
  expect(state.grants.has(dev3Revoked)).toBe(false);

  await save({ ...pageA, blocks: [{ type: "paragraph", content: "Dev1 after rotate" }] });
  await syncNow();

  const att2Id = att2Ref.slice("veylo-file:".length);
  expect((await currentDb().attachments.get(att2Id))?.asset.keyVersion).toBe(2);
  expect(await (await fetch(await attachmentUrl(att1Ref))).text()).toBe("v1-uploaded");
  expect(await (await fetch(await attachmentUrl(att2Ref))).text()).toBe("v1-pending");
  expect(
    requireValue(useVault.getState().workspaces.find((w) => w.id === personalVaultId)).name,
  ).toBe("Personal Renamed");
  expect((await history(pageA.id)).items.length).toBeGreaterThanOrEqual(2);
  await verifyBackup(JSON.parse((await backup(recovery)).text), recovery);

  await syncStrandedAttachmentFromWorkspace(state, recovery, sharedWsId, personalVaultId);

  await currentDb().items.put(v1BaseItem);
  const { offlineAttId } = await createOfflineDevice2Snapshot({
    v1Bundle,
    recovery,
    pageA,
    v1Att1Id: att1Id,
    pair2,
    pair1,
    workspaces: state.workspaces,
  });
  await verifyDevice2CatchUp({
    state,
    dev2,
    v1Bundle,
    recovery,
    pageA,
    att1Ref,
    att2Ref,
    offlineAttId,
  });
});

it("recovers from interrupted rotations, 409 conflicts, in-flight sync, and catches up across double rotation", async () => {
  const dev1 = crypto.randomUUID();
  const dev2 = crypto.randomUUID();
  const pair2 = await generateDeviceKeyPair(dev2);
  const recovery = generateRecoveryKey();
  const state = emptyCloudState(dev1);
  vi.stubGlobal("fetch", createCloudStub(state));

  const prf1 = await prfPasskey("registration-response");
  passkey.authentication.mockResolvedValue(prf1.assertion);
  await createSyncedVault(recovery);
  const pair1 = requireValue(await loadDeviceIdentity(currentDb()));
  state.devices = [
    deviceRow(dev1, "Dev1", "approved", pair1),
    deviceRow(dev2, "Dev2", "approved", pair2),
  ];
  await saveDevicePin(currentDb(), state.bundle.id, devicePin(pair2));

  const vaultId = state.bundle.vaults[0].id;
  const note = { ...createItem(), title: "Resilience Note" };
  await save(note);
  await syncNow();
  const dev2V1Bundle = state.bundle;

  // 1. Offline rotation must be refused on a restored passkeyAccess bundle even without userId/keyVersion meta
  await currentDb().meta.delete("userId");
  await currentDb().meta.delete("keyVersion");
  useVault.setState({ session: null });
  vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
  await expect(rotate(vaultId, recovery)).rejects.toThrow("オンライン");
  expect((await currentDb().bundle())?.vaults[0].keyVersion).toBe(1);
  vi.restoreAllMocks();
  vi.stubGlobal("fetch", createCloudStub(state));
  await currentDb().meta.put({ key: "userId", value: state.bundle.id });
  await currentDb().meta.put({ key: "keyVersion", value: 1 });
  useVault.setState({ session: { userId: state.bundle.id, deviceId: dev1, approved: true } });

  // 2. 409 KEY_CONFLICT during rotate leaves local bundle at v1 and unlocks retry
  const versionBeforeConflict = state.version;
  state.nextKeysPostError = Response.json({ error: "KEY_CONFLICT" }, { status: 409 });
  await expect(rotate(vaultId, recovery, await rotationRecipients())).rejects.toMatchObject({
    status: 409,
  });
  expect((await currentDb().bundle())?.vaults[0].keyVersion).toBe(1);
  await openVault(recovery);
  expect(state.version).toBe(versionBeforeConflict + 1);
  expect(state.bundle).toStrictEqual(dev2V1Bundle);
  expect((await currentDb().meta.get("keyVersion"))?.value).toBe(state.version);

  // 3. Local saveKeyBundle failure after server commits v2 leaves local at v1, then connect("login") recovers
  const meta = currentDb().meta;
  meta.hook("updating", failBundleSave);
  try {
    await expect(rotate(vaultId, recovery, await rotationRecipients())).rejects.toThrow(
      "disk full",
    );
  } finally {
    meta.hook("updating").unsubscribe(failBundleSave);
  }
  expect((await currentDb().bundle())?.vaults[0].keyVersion).toBe(1);
  expect(state.bundle.vaults[0].keyVersion).toBe(2);
  await connect("login");
  expect((await currentDb().bundle())?.vaults[0].keyVersion).toBe(2);

  // 4. A later sync failure keeps the committed rotation and v3 outbox for retry.
  const revocationRotation = { userId: state.bundle.id, deviceId: dev1 };
  useVault.setState({ revocationRotation });
  state.nextSyncError = new TypeError("sync interrupted");
  await expect(rotate(vaultId, recovery, await rotationRecipients())).rejects.toThrow(
    "sync interrupted",
  );
  expect((await currentDb().bundle())?.vaults[0].keyVersion).toBe(3);
  expect((await currentDb().queue.toArray())[0]?.item.keyVersion).toBe(3);
  expect(useVault.getState().revocationRotation).toStrictEqual({
    ...revocationRotation,
    notesKeyVersion: 3,
  });
  await openVault(recovery);
  await syncNow();
  expect(await currentDb().queue.count()).toBe(0);

  // 5. Device 2 catching up directly from v1 to v3 across double rotation
  await resetToSetup();
  const dev2Store = await openAccountStore(dev2V1Bundle.id);
  registerAccount(dev2V1Bundle.id, "cloud", true);
  await dev2Store.meta.put({ key: "bundle", value: dev2V1Bundle });
  await dev2Store.meta.put({ key: "userId", value: dev2V1Bundle.id });
  await dev2Store.meta.put({ key: "keyVersion", value: 1 });
  await dev2Store.meta.put({ key: "deviceIdentity", value: pair2 });
  await saveDevicePin(dev2Store, state.bundle.id, devicePin(pair1));
  state.activeDeviceId = dev2;
  passkey.authentication.mockResolvedValueOnce((await prfPasskey("cred-dev2")).assertion);
  await connect("login");
  expect(useVault.getState().phase).toBe("open");
  expect((await currentDb().bundle())?.vaults[0].keyVersion).toBe(3);
  await syncNow();
  expect(useVault.getState().items.some((i) => i.id === note.id)).toBe(true);

  // 6. In-flight syncDone waits cleanly before rotate() proceeds
  let releaseSync!: () => void;
  const blockedSync = new Promise<void>((resolve) => {
    releaseSync = resolve;
  });
  const baseFetch = createCloudStub(state);
  const syncGate = stubBlockedSyncBeforeRotateFetch(baseFetch, blockedSync);
  const inFlight = syncNow();
  await expect.poll(() => syncGate.hasPullStarted()).toBe(true);
  const pendingRotate = rotate(vaultId, recovery, await rotationRecipients());
  await new Promise((resolve) => setTimeout(resolve, 10));
  expect(syncGate.getRotateCallsBeforeSyncEnds()).toBe(0);
  releaseSync();
  await Promise.all([inFlight, pendingRotate]);
  expect(syncGate.getRotateCallsBeforeSyncEnds()).toBe(0);
  expect((await currentDb().bundle())?.vaults[0].keyVersion).toBe(4);
});

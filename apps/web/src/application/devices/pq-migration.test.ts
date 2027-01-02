import { assert, expect, it, vi } from "vite-plus/test";
import {
  stagePqIdentity,
  reconcilePqIdentity,
  recordPqDispatch,
  buildLoginProof,
} from "@/application/devices/device-migration.client";
import { pqNotesKey } from "@/application/sync/pq-notes.client";
import { createVaultFeatures } from "@/application/vault-features.client";
import { VaultRuntime } from "@/application/vault-state.client";
import { verifyReceivedWorkspaceCheckpoint } from "@/application/workspaces/workspace-checkpoint-chain.client";
import { verifyWorkspaceMemberCode } from "@/application/workspaces/workspace-trust.client";
import { api } from "@veylo/api-client";
import {
  encryptAccountDisplayName,
  decryptAccountDisplayName,
  unlockWithAccessKey,
  setupSyncedVault,
  type DeviceKeyPair,
  generateDeviceKeyPair,
  workspaceCheckpointDigest,
  signWorkspaceMigration,
  signWorkspaceCheckpoint,
  formatWorkspaceVerificationCode,
  rotateVaultWithNewAccessKey,
  generateRecoveryKey,
  encode,
  signDeviceProof,
  verifyDeviceProof,
} from "@veylo/crypto";
import {
  CLASSICAL_SUITE,
  WORKSPACE_GRANT_SUITE,
  workspaceCheckpointTranscript,
  PQ_REVIEW,
} from "@veylo/shared";
import { LocalStore } from "@veylo/storage";
import {
  createSelfDeviceGrant,
  commitDeviceIdentity,
  loadDeviceIdentity,
} from "./device-identity.client";
import { prepareRotationGrants } from "./device-rotation.client";
import { devicePin, saveDevicePin, loadDeviceTrust } from "./device-trust.client";
import { exchangeCode, migrationTargets } from "./migration-peers.client";

vi.hoisted(() => {
  vi.stubEnv("MODE", "pq-review");
});

it("keeps the original device through concurrent staging and commits only the confirmed new fingerprint after reopening", async () => {
  expect(PQ_REVIEW).toBe(true);
  const runtime = new VaultRuntime();
  const store = new LocalStore(crypto.randomUUID());
  try {
    const old = await legacyPair();
    const { deviceId } = old;
    await commitDeviceIdentity(store, old);
    const [first, second] = await Promise.all([
      stagePqIdentity(store, old),
      stagePqIdentity(store, old),
    ]);
    expect(first.fingerprint).toBe(second.fingerprint);
    expect(first.fingerprint).not.toBe(old.fingerprint);
    await reconcilePqIdentity(store, deviceId, first.fingerprint);
    expect((await loadDeviceIdentity(store))?.fingerprint).toBe(old.fingerprint);
    const { bundle, vakBytes, recoveryPublicKey } = await setupSyncedVault(generateRecoveryKey());
    const grant = await createSelfDeviceGrant(first, bundle.id, vakBytes, 1);
    const data = { bundle, grant, vakBytes, version: 2 };
    await expect(
      recordPqDispatch(store, old, first, { ...data, vakBytes: new Uint8Array(32) }),
    ).rejects.toThrow("自己配布鍵を検証できません");
    await recordPqDispatch(store, old, first, data);
    store.close();
    await store.open();
    await reconcilePqIdentity(store, crypto.randomUUID(), first.fingerprint);
    await reconcilePqIdentity(store, deviceId, old.fingerprint);
    const login = await buildLoginProof(old, "login", store);
    expect(login.stagedProof?.signPublicKey).toBe(first.signPublicKey);
    vi.spyOn(api.v1.keys, "get")
      .mockResolvedValueOnce({ bundle, version: 1 })
      .mockResolvedValue({ bundle, version: 2 });
    await expect(reconcilePqIdentity(store, deviceId, first.fingerprint)).rejects.toThrow("鍵束");
    vi.spyOn(api.v1.devices.grant, "options").mockResolvedValue({
      deviceId,
      challenge: crypto.randomUUID(),
    });
    const claim = {
      grant,
      recoveryPublicKey,
      approverSignPublicKey: first.signPublicKey,
      targetSignPublicKey: first.signPublicKey,
      targetEncryptPublicKey: first.encryptPublicKey,
    };
    vi.spyOn(api.v1.devices.grant, "claim")
      .mockResolvedValueOnce({ ...claim, grant: { ...grant, id: crypto.randomUUID() } })
      .mockResolvedValue(claim);
    await expect(reconcilePqIdentity(store, deviceId, first.fingerprint)).rejects.toThrow(
      "移行後の自己配布鍵を確認できません",
    );
    expect((await loadDeviceIdentity(store))?.fingerprint).toBe(old.fingerprint);
    await store.meta.put({ key: "bundle", value: bundle });
    const sessions = createVaultFeatures(runtime).session;
    const session = {
      approved: true,
      deviceId,
      userId: bundle.id,
      keyFingerprint: first.fingerprint,
    };
    const restored = await sessions.sessionApproval(store, session, old);
    expect(restored.request).toBeUndefined();
    expect(restored.fingerprint).toBe(first.fingerprint);
    expect((await store.meta.get(pqNotesKey(bundle.vaults[0].id)))?.value).toBe(1);
    const current = await loadDeviceIdentity(store);
    assert(current);
    expect(current.fingerprint).toBe(first.fingerprint);
    expect(current.signPrivateKey.extractable).toBe(false);
    expect(current.encryptPrivateKey.extractable).toBe(false);
    const proof = { ...current, purpose: "login" as const, challenge: crypto.randomUUID() };
    expect(
      await verifyDeviceProof(
        first.signPublicKey,
        await signDeviceProof(current.signPrivateKey, proof),
        proof,
      ),
    ).toBe(true);
    await expect(stagePqIdentity(store, old)).rejects.toThrow("端末が変更されました");
    await expect(commitDeviceIdentity(store, old)).rejects.toThrow("旧形式");
    // Without a verified migration the same fingerprint change requires approval.
    expect((await sessions.sessionApproval(store, session, old)).request).toMatchObject({
      deviceId,
      fingerprint: first.fingerprint,
    });
  } finally {
    runtime.lockChannel?.close();
    vi.restoreAllMocks();
    await store.delete();
  }
});

async function legacyPair() {
  const signing = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, [
    "sign",
    "verify",
  ]);
  const encryption = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, false, [
    "deriveBits",
  ]);
  const deviceId = crypto.randomUUID();
  const old = {
    deviceId,
    signPrivateKey: signing.privateKey,
    encryptPrivateKey: encryption.privateKey,
    signPublicKey: encode(new Uint8Array(await crypto.subtle.exportKey("spki", signing.publicKey))),
    encryptPublicKey: encode(
      new Uint8Array(await crypto.subtle.exportKey("spki", encryption.publicKey)),
    ),
    fingerprint: encode(crypto.getRandomValues(new Uint8Array(32))),
  };
  const binding = JSON.stringify([
    "veylo",
    1,
    "device-binding",
    deviceId,
    old.signPublicKey,
    old.encryptPublicKey,
  ]);
  old.fingerprint = encode(
    new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(binding))),
  );
  return old;
}

it.for([
  { status: "approved", expected: "next" },
  { status: "revoked", expected: "previous" },
] as const)(
  "checks the grant and the $status third device before promoting directly paired pins after restart",
  async ({ status, expected }) => {
    const recoveryKey = generateRecoveryKey();
    const nextRecoveryKey = generateRecoveryKey();
    const { bundle, keys } = await setupSyncedVault(recoveryKey);
    const userId = bundle.id;
    vi.spyOn(api.v1.keys, "get").mockResolvedValue({
      bundle,
      version: 1,
      minimumSuite: 1,
      recoverySuite: 1,
    });
    const coordinator = new LocalStore(crypto.randomUUID());
    const peer = new LocalStore(crypto.randomUUID());
    const third = new LocalStore(crypto.randomUUID());
    try {
      const init = async (store: LocalStore) => {
        const previous = await legacyPair();
        await commitDeviceIdentity(store, previous);
        await store.meta.bulkPut([
          { key: "bundle", value: bundle },
          { key: "keyVersion", value: 1 },
        ]);
        return { previous, next: await stagePqIdentity(store, previous) };
      };
      const a = await init(coordinator);
      const b = await init(peer);
      const c = await init(third);
      await saveDevicePin(third, userId, devicePin(a.previous));
      await saveDevicePin(coordinator, userId, devicePin(c.previous));
      const deviceId = b.next.deviceId;
      const start = await exchangeCode(coordinator, a, "start", "");
      await expect(exchangeCode(peer, b, "reply", start)).rejects.toThrow("移行コード");
      await saveDevicePin(peer, userId, devicePin(a.previous));
      await saveDevicePin(coordinator, userId, devicePin(b.previous));
      const targets = () =>
        migrationTargets(coordinator, userId, devicePin(a.next), [
          devicePin(b.previous),
          devicePin(c.previous),
        ]);
      await expect(targets()).rejects.toThrow("0/2 台");
      const reply = await exchangeCode(peer, b, "reply", start);
      await exchangeCode(coordinator, a, "collect", reply);
      await expect(targets()).rejects.toThrow(
        `1/2 台です。「アカウントと端末」で ${c.previous.deviceId.slice(0, 8)}`,
      );
      const otherReply = await exchangeCode(third, c, "reply", start);
      await expect(exchangeCode(peer, b, "collect", otherReply)).rejects.toThrow("移行コード");
      await saveDevicePin(peer, userId, devicePin(c.previous));
      await exchangeCode(peer, b, "collect", otherReply);
      await exchangeCode(coordinator, a, "collect", otherReply);
      const recipients = await targets();
      expect(recipients.targets).toStrictEqual([
        devicePin(a.next),
        devicePin(b.next),
        devicePin(c.next),
      ]);
      const rotated = await rotateVaultWithNewAccessKey(bundle, bundle.vaults[0].id, {
        recoveryKey,
        nextRecoveryKey,
      });
      const previous = await encryptAccountDisplayName(bundle, keys, "個人用");
      const opened = await unlockWithAccessKey(rotated.bundle, rotated.vakBytes);
      const sampleCard = recipients.migrationPeers?.[0];
      assert(sampleCard);
      const oversized = Array.from({ length: 125 }, () => sampleCard);
      await expect(
        prepareRotationGrants(
          coordinator,
          { identity: a.next, previous: a.previous, ...recipients, migrationPeers: oversized },
          rotated,
          { baseVersion: 1, recoveryKey: { recoveryKey, nextRecoveryKey } },
        ),
      ).rejects.toThrow("送信上限");
      expect((await buildLoginProof(a.previous, "login", coordinator)).stagedProof).toBeUndefined();
      const { grants, recoveryChange } = await prepareRotationGrants(
        coordinator,
        { identity: a.next, previous: a.previous, ...recipients },
        rotated,
        {
          baseVersion: 1,
          recoveryKey: { recoveryKey, nextRecoveryKey },
          profile: { previous, keys: opened },
        },
      );
      const replacement = recoveryChange?.migrationDisplayName?.next;
      expect(await decryptAccountDisplayName(rotated.bundle, opened, replacement)).toBe("個人用");
      await expect(decryptAccountDisplayName(bundle, keys, replacement)).rejects.toThrow(
        expect.objectContaining({ name: "OperationError" }),
      );
      expect(recoveryChange?.migrationPeers).toHaveLength(2);
      peer.close();
      await peer.open();
      expect((await buildLoginProof(b.previous, "login", peer)).stagedProof?.signPublicKey).toBe(
        b.next.signPublicKey,
      );
      vi.spyOn(api.v1.keys, "get").mockResolvedValue({ bundle: rotated.bundle, version: 2 });
      vi.spyOn(api.v1.devices.grant, "options").mockResolvedValue({
        deviceId,
        challenge: crypto.randomUUID(),
      });
      const claim = {
        grant: grants[1],
        recoveryPublicKey: null,
        approverSignPublicKey: a.next.signPublicKey,
        targetSignPublicKey: b.next.signPublicKey,
        targetEncryptPublicKey: b.next.encryptPublicKey,
      };
      vi.spyOn(api.v1.devices.grant, "claim")
        .mockResolvedValueOnce({
          ...claim,
          grant: { ...claim.grant, signature: grants[0].signature },
        })
        .mockResolvedValue(claim);
      await expect(reconcilePqIdentity(peer, deviceId, b.next.fingerprint)).rejects.toThrow(
        "端末の鍵共有署名を検証できませんでした",
      );
      expect((await loadDeviceIdentity(peer))?.fingerprint).toBe(b.previous.fingerprint);
      expect((await loadDeviceTrust(peer, userId)).pins).toStrictEqual([
        devicePin(a.previous),
        devicePin(c.previous),
      ]);
      vi.spyOn(api.v1.devices, "list").mockResolvedValue([
        {
          ...devicePin(c.next),
          status,
          name: "C",
          createdAt: 1,
          lastSeenAt: 1,
        },
      ]);
      await reconcilePqIdentity(peer, deviceId, b.next.fingerprint);
      expect((await loadDeviceIdentity(peer))?.fingerprint).toBe(b.next.fingerprint);
      expect((await loadDeviceTrust(peer, userId)).pins).toStrictEqual([
        devicePin(a.next),
        devicePin(c[expected]),
      ]);
      vi.mocked(api.v1.devices.grant.options).mockResolvedValue({
        deviceId: a.next.deviceId,
        challenge: crypto.randomUUID(),
      });
      vi.mocked(api.v1.devices.grant.claim).mockResolvedValue({
        ...claim,
        grant: grants[0],
        targetSignPublicKey: a.next.signPublicKey,
        targetEncryptPublicKey: a.next.encryptPublicKey,
      });
      await reconcilePqIdentity(coordinator, a.next.deviceId, a.next.fingerprint);
      expect((await loadDeviceTrust(coordinator, userId)).pins).toStrictEqual([
        devicePin(c.next),
        devicePin(b.next),
      ]);
    } finally {
      vi.restoreAllMocks();
      await coordinator.delete();
      await peer.delete();
      await third.delete();
    }
  },
);

const signer = (pair: DeviceKeyPair) => ({
  ownerDeviceId: pair.deviceId,
  ownerSignPublicKey: pair.signPublicKey,
  ownerEncryptPublicKey: pair.encryptPublicKey,
  ownerKeyFingerprint: pair.fingerprint,
});

it("requires independent verification of the upgraded owner even with pinned classical history", async () => {
  const store = new LocalStore(crypto.randomUUID());
  try {
    const owner = await legacyPair();
    const member = await legacyPair();
    const ownerId = crypto.randomUUID();
    const userId = crypto.randomUUID();
    const workspaceId = crypto.randomUUID();
    const members = [
      { userId: ownerId, membershipId: crypto.randomUUID(), role: "editor" as const },
      { userId, membershipId: crypto.randomUUID(), role: "viewer" as const },
    ];
    const recipients = (devices: DeviceKeyPair[]) =>
      devices.map((pair, index) => ({
        ...members[index],
        deviceId: pair.deviceId,
        keyFingerprint: pair.fingerprint,
        signPublicKey: pair.signPublicKey,
        encryptPublicKey: pair.encryptPublicKey,
      }));
    const body = {
      v: 1 as const,
      suite: CLASSICAL_SUITE,
      workspaceId,
      ownerId,
      ...signer(owner),
      keyVersion: 2,
      historyDigest: "A".repeat(43),
      metadata: { v: 1 as const, iv: "A".repeat(16), data: "E".repeat(64) },
      rotationId: crypto.randomUUID(),
      rotatedAt: Date.now(),
      members,
      recipients: recipients([owner, member]),
      removedMembershipIds: [],
    } as const;
    const priorBody = { ...body, removedMembershipIds: [] };
    const signed = await crypto.subtle.sign(
      { name: "ECDSA", hash: "SHA-256" },
      owner.signPrivateKey,
      new TextEncoder().encode(workspaceCheckpointTranscript(priorBody)),
    );
    const prior = { ...priorBody, signature: encode(new Uint8Array(signed)) };
    await store.meta.put({ key: `workspace-checkpoint:${workspaceId}`, value: prior });
    const a = await generateDeviceKeyPair(owner.deviceId);
    const b = await generateDeviceKeyPair(member.deviceId);
    const next = await signWorkspaceCheckpoint(a.signPrivateKey, {
      ...priorBody,
      ...signer(a),
      keyVersion: 3,
      suite: WORKSPACE_GRANT_SUITE,
      previousCheckpointDigest: await workspaceCheckpointDigest(prior),
      migrationSignature: await signWorkspaceMigration(prior, owner, a),
      recipients: recipients([a, b]),
    });
    const receive = () =>
      verifyReceivedWorkspaceCheckpoint(store, next, {
        userId,
        deviceId: b.deviceId,
        fingerprint: b.fingerprint,
      });
    await expect(receive()).rejects.toThrow("移行後の所有者端末");
    await verifyWorkspaceMemberCode({
      store,
      workspaceId,
      peerUserId: ownerId,
      code: formatWorkspaceVerificationCode({
        workspaceId,
        userId: ownerId,
        deviceId: a.deviceId,
        keyFingerprint: a.fingerprint,
      }),
      assertScope: () => {},
    });
    expect((await receive()).next).toStrictEqual(next);
  } finally {
    await store.delete();
  }
});

import { expect, it, vi } from "vite-plus/test";
import { VaultAccountSession } from "@/application/account/vault-account-session.client";
import {
  stagePqIdentity,
  reconcilePqIdentity,
  recordPqDispatch,
  buildLoginProof,
} from "@/application/devices/device-migration.client";
import { pqNotesKey } from "@/application/sync/pq-notes.client";
import { VaultRuntime } from "@/application/vault-state.client";
import { api } from "@veylo/api-client";
import {
  setupSyncedVault,
  generateRecoveryKey,
  encode,
  signDeviceProof,
  verifyDeviceProof,
} from "@veylo/crypto";
import { PQ_REVIEW } from "@veylo/shared";
import { LocalStore } from "@veylo/storage";
import {
  createSelfDeviceGrant,
  commitDeviceIdentity,
  loadDeviceIdentity,
} from "./device-identity.client";

function unused(): never {
  throw new Error("unexpected account operation");
}

vi.hoisted(() => {
  vi.stubEnv("MODE", "pq-review");
});

it("keeps the original device through concurrent staging and commits only the confirmed new fingerprint after reopening", async () => {
  expect(PQ_REVIEW).toBe(true);
  const store = new LocalStore(crypto.randomUUID());
  try {
    const signing = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, [
      "sign",
      "verify",
    ]);
    const encryption = await crypto.subtle.generateKey(
      { name: "ECDH", namedCurve: "P-256" },
      false,
      ["deriveBits"],
    );
    const deviceId = crypto.randomUUID();
    const old = {
      deviceId,
      signPrivateKey: signing.privateKey,
      encryptPrivateKey: encryption.privateKey,
      signPublicKey: encode(
        new Uint8Array(await crypto.subtle.exportKey("spki", signing.publicKey)),
      ),
      encryptPublicKey: encode(
        new Uint8Array(await crypto.subtle.exportKey("spki", encryption.publicKey)),
      ),
      fingerprint: encode(crypto.getRandomValues(new Uint8Array(32))),
    };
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
    ).rejects.toThrow();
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
    await expect(reconcilePqIdentity(store, deviceId, first.fingerprint)).rejects.toThrow();
    expect((await loadDeviceIdentity(store))?.fingerprint).toBe(old.fingerprint);
    await store.meta.put({ key: "bundle", value: bundle });
    const sessions = new VaultAccountSession(new VaultRuntime(), unused, unused);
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
    if (!current) throw new Error("missing device");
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
    vi.restoreAllMocks();
    await store.delete();
  }
});

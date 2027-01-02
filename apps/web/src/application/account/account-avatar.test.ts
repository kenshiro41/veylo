import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import {
  readPersonalAvatarBytes,
  removeCloudAccountAvatar,
  resolveAccountAvatar,
  sameAvatarEnvelope,
  updateCloudAccountAvatar,
} from "@/application/account/account-avatar.client";
import { VaultRuntime, useVault } from "@/application/vault-state.client";
import { api } from "@veylo/api-client";
import {
  encryptAccountAvatar,
  encryptAccountAvatarRef,
  generateRecoveryKey,
  setupSyncedVault,
  unlock,
} from "@veylo/crypto";
import type { Session } from "@veylo/shared";
import { type LocalStore, deleteAllAccountStores } from "@veylo/storage";

const TINY_PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53,
  0xde, 0x00, 0x00, 0x00, 0x0c, 0x49, 0x44, 0x41, 0x54, 0x08, 0xd7, 0x63, 0xf8, 0xcf, 0xc0, 0x00,
  0x00, 0x03, 0x01, 0x01, 0x00, 0x18, 0xdd, 0x8d, 0xb0, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e,
  0x44, 0xae, 0x42, 0x60, 0x82,
]);

let runtime: VaultRuntime;
let store: LocalStore;

beforeEach(async () => {
  vi.spyOn(navigator, "onLine", "get").mockReturnValue(true);
  await deleteAllAccountStores();
  useVault.reset();
  runtime = new VaultRuntime();
});

afterEach(async () => {
  runtime.closeStore();
  useVault.reset();
  await deleteAllAccountStores();
  vi.restoreAllMocks();
});

async function setupCloudRuntime() {
  const recoveryKey = generateRecoveryKey();
  const { bundle } = await setupSyncedVault(recoveryKey);
  const keys = await unlock(bundle, recoveryKey);
  store = await runtime.openStore(bundle.id);
  runtime.keys = keys;
  const session: Session = {
    userId: bundle.id,
    deviceId: "dev-1",
    approved: true,
    hasGrant: true,
    rpId: "veylo.example",
    encryptedDisplayName: null,
  };
  useVault.setState({ phase: "open", bundle, session, accountId: bundle.id });
  return { bundle, keys, session };
}

it("compares avatar envelopes accurately", () => {
  expect(sameAvatarEnvelope(null, undefined)).toBe(true);
  expect(sameAvatarEnvelope({ v: 1, iv: "a", data: "b" }, null)).toBe(false);
  expect(sameAvatarEnvelope({ v: 1, iv: "a", data: "b" }, { v: 1, iv: "a", data: "b" })).toBe(true);
  expect(sameAvatarEnvelope({ v: 1, iv: "a", data: "b" }, { v: 1, iv: "a", data: "c" })).toBe(
    false,
  );
});

it("resolves personal avatar from remote API, caches locally, and handles offline/corrupt cases", async () => {
  const { bundle, keys, session } = await setupCloudRuntime();

  // No avatar ref yet -> resolves undefined
  expect(await resolveAccountAvatar(runtime, store, bundle, keys)).toBeUndefined();

  // Encrypt avatar ref and asset
  const avatarId = crypto.randomUUID();
  const asset = await encryptAccountAvatar(bundle, keys, TINY_PNG, avatarId);
  const encryptedAvatar = await encryptAccountAvatarRef(bundle, keys, {
    avatarId,
    mimeType: "image/png",
    revision: 1,
  });
  useVault.setState({ session: { ...session, encryptedAvatar } });

  // Offline without cached asset -> returns null
  vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
  expect(await readPersonalAvatarBytes(store, bundle, keys)).toBeNull();

  // Online -> fetches from API, caches, and resolves object URL
  vi.spyOn(navigator, "onLine", "get").mockReturnValue(true);
  const getSpy = vi.spyOn(api.v1.account.avatar, "get").mockResolvedValueOnce(asset);
  const url = await resolveAccountAvatar(runtime, store, bundle, keys);
  expect(url).toMatch(/^blob:/);
  expect(useVault.getState().accountAvatarUrl).toBe(url);
  expect(getSpy).toHaveBeenCalledWith(avatarId);

  // Second call uses local cache without hitting API again
  const cached = await readPersonalAvatarBytes(store, bundle, keys);
  expect(cached?.avatarId).toBe(avatarId);
  expect(cached?.mimeType).toBe("image/png");
  expect(getSpy).toHaveBeenCalledTimes(1);

  // API fetch failure when asset missing -> returns null cleanly
  await store.meta.delete("encryptedAvatarAsset");
  getSpy.mockRejectedValueOnce(new Error("fetch failed"));
  expect(await readPersonalAvatarBytes(store, bundle, keys)).toBeNull();
});

it("updates and removes cloud account avatar and enforces approved cloud vault guard", async () => {
  const { bundle } = await setupCloudRuntime();
  const actions = {
    keys: { requireKeyChangeCloud: vi.fn().mockResolvedValue(undefined) },
    transition: { assertNotLocked: vi.fn() },
  };
  const updateSpy = vi.spyOn(api.v1.account.avatar, "update").mockResolvedValue(undefined);
  const removeSpy = vi.spyOn(api.v1.account.avatar, "remove").mockResolvedValue(undefined);

  const file = new File([TINY_PNG], "avatar.png", { type: "image/png" });
  await updateCloudAccountAvatar(runtime, actions, file);

  expect(updateSpy).toHaveBeenCalledTimes(1);
  expect(useVault.getState().accountAvatarUrl).toMatch(/^blob:/);
  expect(useVault.getState().session?.encryptedAvatar).toBeDefined();

  await removeCloudAccountAvatar(runtime, actions);
  expect(removeSpy).toHaveBeenCalledWith({ expectedUserId: bundle.id });
  expect(useVault.getState().accountAvatarUrl).toBeUndefined();
  expect(useVault.getState().session?.encryptedAvatar).toBeNull();

  // Unapproved session rejects both update and remove
  useVault.setState({ session: null });
  await expect(updateCloudAccountAvatar(runtime, actions, file)).rejects.toThrow(
    "承認済みのクラウドアカウントで保管庫を開いてください",
  );
  await expect(removeCloudAccountAvatar(runtime, actions)).rejects.toThrow(
    "承認済みのクラウドアカウントで保管庫を開いてください",
  );
});

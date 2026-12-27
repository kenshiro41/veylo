import {
  assertLocalPasskey,
  loadLocalPasskeys,
  saveLocalPasskeys,
} from "@/application/account/local-passkeys.client";
import { type VaultAccountKeys } from "@/application/account/vault-account-keys.client";
import { loadDeviceIdentity } from "@/application/devices/device-identity.client";
import { loadDeviceTrust } from "@/application/devices/device-trust.client";
import { type VaultLifecycle } from "@/application/lifecycle/vault-lifecycle.client";
import { type VaultTransitions } from "@/application/lifecycle/vault-transitions.client";
import { type VaultRuntime, useVault } from "@/application/vault-state.client";
import { unwrapAccessKeyWithPasskey } from "@veylo/crypto";
import { type LocalPasskeyRecord } from "@veylo/shared";
import { type LocalStore, readAccountRegistry } from "@veylo/storage";

type Dependencies = {
  lifecycle: Pick<VaultLifecycle, "openWithAccessKey">;
  transition: Pick<VaultTransitions, "assertNotLocked">;
};

const set = useVault.setState;

function assertSameAccountScope(params: {
  runtime: VaultRuntime;
  store: LocalStore;
  epoch: number;
  accountEpoch: number;
  actions: Dependencies;
}) {
  params.actions.transition.assertNotLocked(params.epoch);
  if (
    params.runtime.accountGeneration !== params.accountEpoch ||
    params.runtime.store !== params.store
  ) {
    throw new Error("保管庫はロックされています");
  }
}

async function updateStoredPasskeyCounter(
  store: LocalStore,
  records: LocalPasskeyRecord[],
  id: string,
  counter: number,
) {
  if (!records.some((entry) => entry.id === id)) return;
  const now = Date.now();
  await saveLocalPasskeys(
    store,
    records.map((entry) => (entry.id === id ? { ...entry, counter, lastUsedAt: now } : entry)),
  );
}

async function assertOfflineSyncedEligible(
  store: LocalStore,
  loadPending: VaultAccountKeys["pendingKeys"],
) {
  if (readAccountRegistry().pendingLogoutAccountId || useVault.getState().pendingLogout) {
    throw new Error("ログアウトが完了していません。オンラインに戻ってから再試行してください");
  }
  const bundle = await store.bundle();
  if (!bundle?.passkeyAccess || bundle.passkeyAccess.credentials.length === 0) {
    throw new Error(
      "この保管庫はオフラインでのパスキー解除に対応していません。復旧キーで開いてください",
    );
  }
  if (await loadPending(store)) {
    throw new Error("鍵が更新されています。オンラインで同期するか復旧キーで解除してください");
  }
  const identity = await loadDeviceIdentity(store);
  if (!identity) {
    throw new Error(
      "この端末は承認済みとして確認できません。オンラインでログインするか復旧キーで解除してください",
    );
  }
  const trust = await loadDeviceTrust(store, bundle.id);
  if (trust.revoked.includes(identity.deviceId)) {
    set({ deviceRevoked: true });
    throw new Error("この端末は失効済みのため、オフラインのパスキー解除は利用できません");
  }
  const approvalCount = await store.meta
    .where("key")
    .startsWith(`deviceApproval:${bundle.id}:`)
    .count();
  if (approvalCount > 0) throw new Error("端末の承認が完了していません");
  return bundle;
}

export async function unlockLocalPasskeyVault(params: {
  runtime: VaultRuntime;
  store: LocalStore;
  epoch: number;
  actions: Dependencies;
}) {
  const { runtime, store, epoch, actions } = params;
  const accountEpoch = runtime.accountGeneration;
  const bundle = await store.bundle();
  if (!bundle?.passkeyAccess) throw new Error("パスキー解除に対応していない保管庫です");
  const records = await loadLocalPasskeys(store);
  const verified = await assertLocalPasskey({
    vaultId: bundle.id,
    allowRecords: records,
    purpose: "local-unlock",
  });
  const scope = { runtime, store, epoch, accountEpoch, actions };
  assertSameAccountScope(scope);
  const vakBytes = await unwrapAccessKeyWithPasskey(bundle, verified.key);
  try {
    assertSameAccountScope(scope);
    await updateStoredPasskeyCounter(store, records, verified.id, verified.counter);
    assertSameAccountScope(scope);
    await actions.lifecycle.openWithAccessKey(vakBytes, epoch);
  } finally {
    vakBytes.fill(0);
  }
}

export async function unlockOfflineSyncedVault(params: {
  runtime: VaultRuntime;
  store: LocalStore;
  epoch: number;
  actions: Dependencies;
  loadPending: VaultAccountKeys["pendingKeys"];
}) {
  const { runtime, store, epoch, actions, loadPending } = params;
  const accountEpoch = runtime.accountGeneration;
  const bundle = await assertOfflineSyncedEligible(store, loadPending);
  const credentialIds = bundle.passkeyAccess?.credentials.map(({ id }) => id) ?? [];
  const records = (await loadLocalPasskeys(store)).filter((entry) =>
    credentialIds.includes(entry.id),
  );
  const verified = await assertLocalPasskey({
    vaultId: bundle.id,
    allowRecords: records,
    allowCredentialIds: credentialIds,
    purpose: "offline-unlock",
    requireStoredKey: false,
  });
  const scope = { runtime, store, epoch, accountEpoch, actions };
  assertSameAccountScope(scope);
  const vakBytes = await unwrapAccessKeyWithPasskey(bundle, verified.key);
  try {
    assertSameAccountScope(scope);
    await updateStoredPasskeyCounter(store, records, verified.id, verified.counter);
    assertSameAccountScope(scope);
    await actions.lifecycle.openWithAccessKey(vakBytes, epoch);
    set({ session: null, syncStatus: "オフラインで解除済み（オンライン復帰後に同期）" });
  } finally {
    vakBytes.fill(0);
  }
}

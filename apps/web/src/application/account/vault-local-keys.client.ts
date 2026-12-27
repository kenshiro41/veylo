import { publishCommittedKeyBundle } from "@/application/account/key-state.client";
import {
  assertLocalPasskey,
  loadAccountLabel,
  loadLocalPasskeys,
  registerLocalPasskey,
  saveAccountLabel,
  saveLocalPasskeys,
} from "@/application/account/local-passkeys.client";
import { openRuntimeVak, sealRuntimeVak } from "@/application/devices/device-identity.client";
import { verifyLocalKeys } from "@/application/lifecycle/vault-key-verification.client";
import { type VaultLifecycle } from "@/application/lifecycle/vault-lifecycle.client";
import { type SealedVak, type VaultRuntime } from "@/application/vault-state.client";
import { type VaultWorkspaces } from "@/application/workspaces/vault-workspaces.client";
import {
  type Unlocked,
  addPasskeyWrapWithAccessKey,
  enableDeviceKeyAccess,
  removePasskeyWrap,
  unlock,
  unlockWithAccessKey,
  unwrapAccessKeyWithPasskey,
  unwrapAccessKeyWithRecovery,
} from "@veylo/crypto";
import {
  type KeyBundle,
  type LocalPasskeyRecord,
  type PasskeySummary,
  requireValue,
} from "@veylo/shared";
import { type LocalStore } from "@veylo/storage";

type Dependencies = {
  lifecycle: Pick<VaultLifecycle, "openWithAccessKey">;
  workspaces: Pick<VaultWorkspaces, "cachedWorkspaces">;
};

async function commitLocalBundleUpdate(params: {
  runtime: VaultRuntime;
  store: LocalStore;
  expectedBundle: KeyBundle;
  nextBundle: KeyBundle;
  epoch: number;
  accountEpoch: number;
  sealedVak?: SealedVak;
  write: () => Promise<void>;
}) {
  const { runtime, store, expectedBundle, nextBundle, epoch, accountEpoch, sealedVak, write } =
    params;
  await runtime.trackStorageWork(async () => {
    if (
      epoch !== runtime.lockGeneration ||
      accountEpoch !== runtime.accountGeneration ||
      runtime.store !== store
    ) {
      throw new Error("保管庫はロックされています");
    }
    await store.transaction("rw", store.meta, async () => {
      if (JSON.stringify(await store.bundle()) !== JSON.stringify(expectedBundle)) {
        throw new Error("別のタブで鍵が更新されました。再度保管庫を開いてからやり直してください");
      }
      await write();
    });
    publishCommittedKeyBundle({
      runtime,
      store,
      accountEpoch,
      lockEpoch: epoch,
      bundle: nextBundle,
      sealedVak,
    });
  });
  if (store.accountId) {
    runtime.lockChannel?.postMessage({ type: "keys-updated", accountId: store.accountId });
  }
}

async function verifyMigratedKeys(
  store: LocalStore,
  actions: Dependencies,
  migrated: KeyBundle,
  key: { id: string; key: CryptoKey },
) {
  const unwrapped = await unwrapAccessKeyWithPasskey(migrated, key);
  let opened: Unlocked | undefined;
  try {
    opened = await unlockWithAccessKey(migrated, unwrapped);
    await verifyLocalKeys(
      store,
      migrated,
      opened,
      await actions.workspaces.cachedWorkspaces(store),
    );
  } finally {
    unwrapped.fill(0);
    opened?.clear();
  }
}

async function resolveLocalVakForSpare(params: {
  runtime: VaultRuntime;
  bundle: KeyBundle;
  records: LocalPasskeyRecord[];
  recoveryKey?: string;
}) {
  if (params.recoveryKey) {
    return { vakBytes: await unwrapAccessKeyWithRecovery(params.bundle, params.recoveryKey) };
  }
  if (!params.runtime.sealedVak) {
    throw new Error("復旧キーを入力するか、パスキーで保管庫を開いてから追加してください");
  }
  if (params.records.length === 0) {
    throw new Error("復旧キーを入力してこの端末のパスキーを登録してください");
  }
  const verified = await assertLocalPasskey({
    vaultId: params.bundle.id,
    allowRecords: params.records,
    purpose: "local-add-passkey",
  });
  return { vakBytes: await openRuntimeVak(params.runtime.sealedVak), verified };
}

export async function migrateLocalLegacyStore(params: {
  runtime: VaultRuntime;
  store: LocalStore;
  epoch: number;
  actions: Dependencies;
  recoveryKey: string;
  passkeyName?: string;
  accountLabel?: string;
}) {
  const { runtime, store, epoch, actions, recoveryKey, passkeyName, accountLabel } = params;
  const accountEpoch = runtime.accountGeneration;
  const legacy = requireValue(await store.bundle());
  if (!legacy.kdf || legacy.passkeyAccess) {
    throw new Error("この保管庫は既にパスキーに対応しています");
  }
  const legacyKeys = await unlock(legacy, recoveryKey);
  try {
    const { record, key } = await registerLocalPasskey({
      vaultId: legacy.id,
      passkeyName,
      accountLabel,
      purpose: "local-migrate",
    });
    const { bundle: migrated, vakBytes } = await enableDeviceKeyAccess(
      legacy,
      recoveryKey,
      legacyKeys,
      key,
    );
    try {
      await verifyMigratedKeys(store, actions, migrated, key);
      await commitLocalBundleUpdate({
        runtime,
        store,
        expectedBundle: legacy,
        nextBundle: migrated,
        epoch,
        accountEpoch,
        write: async () => {
          await store.meta.put({ key: "bundle", value: migrated });
          await saveLocalPasskeys(store, [record]);
          if (accountLabel !== undefined) await saveAccountLabel(store, accountLabel);
        },
      });
      await actions.lifecycle.openWithAccessKey(vakBytes, epoch);
    } finally {
      vakBytes.fill(0);
    }
  } finally {
    legacyKeys.clear();
  }
}

export async function addLocalPasskeyEntry(params: {
  runtime: VaultRuntime;
  store: LocalStore;
  epoch: number;

  recoveryKey?: string;
  passkeyName?: string;
}) {
  const { runtime, store, epoch, recoveryKey, passkeyName } = params;
  const accountEpoch = runtime.accountGeneration;
  const bundle = requireValue(await store.bundle());
  if (!bundle.passkeyAccess) throw new Error("パスキー解除が有効ではありません");
  const records = await loadLocalPasskeys(store);
  const { vakBytes, verified } = await resolveLocalVakForSpare({
    runtime,
    bundle,
    records,
    recoveryKey,
  });
  try {
    const accountLabel = await loadAccountLabel(store);
    const { record, key } = await registerLocalPasskey({
      vaultId: bundle.id,
      passkeyName,
      accountLabel,
      excludeCredentialIds: bundle.passkeyAccess.credentials.map(({ id }) => id),
      purpose: "local-add-passkey",
    });
    const candidate = await addPasskeyWrapWithAccessKey(bundle, vakBytes, key, runtime.keys);
    const nextSealedVak = runtime.sealedVak
      ? undefined
      : await sealRuntimeVak(vakBytes, candidate.passkeyAccess?.keyVersion ?? 1);
    const now = Date.now();
    const updatedRecords = [
      ...records
        .map((entry) =>
          verified && entry.id === verified.id
            ? { ...entry, counter: verified.counter, lastUsedAt: now }
            : entry,
        )
        .filter((entry) => entry.id !== record.id),
      record,
    ];
    await commitLocalBundleUpdate({
      runtime,
      store,
      expectedBundle: bundle,
      nextBundle: candidate,
      epoch,
      accountEpoch,
      sealedVak: nextSealedVak,
      write: async () => {
        await store.meta.put({ key: "bundle", value: candidate });
        await saveLocalPasskeys(store, updatedRecords);
      },
    });
  } finally {
    vakBytes.fill(0);
  }
}

export async function listStoredLocalPasskeys(store: LocalStore): Promise<PasskeySummary[]> {
  const [bundle, records] = await Promise.all([store.bundle(), loadLocalPasskeys(store)]);
  const credentials = new Set(bundle?.passkeyAccess?.credentials.map(({ id }) => id) ?? []);
  return records.map((record) => ({
    id: record.id,
    unlocks: credentials.has(record.id),
    name: record.name,
    createdAt: record.createdAt,
    lastUsedAt: record.lastUsedAt,
  }));
}

export async function revokeLocalPasskeyEntry(
  runtime: VaultRuntime,
  store: LocalStore,
  id: string,
) {
  const epoch = runtime.lockGeneration;
  const accountEpoch = runtime.accountGeneration;
  const bundle = requireValue(await store.bundle());
  const next = await removePasskeyWrap(bundle, id);
  const records = await loadLocalPasskeys(store);
  const verified = await assertLocalPasskey({
    vaultId: bundle.id,
    allowRecords: records,
    purpose: "local-unlock",
  });
  const now = Date.now();
  const updatedRecords = records
    .filter((entry) => entry.id !== id)
    .map((entry) =>
      entry.id === verified.id ? { ...entry, counter: verified.counter, lastUsedAt: now } : entry,
    );
  await commitLocalBundleUpdate({
    runtime,
    store,
    expectedBundle: bundle,
    nextBundle: next,
    epoch,
    accountEpoch,
    write: async () => {
      await store.meta.put({ key: "bundle", value: next });
      await saveLocalPasskeys(store, updatedRecords);
    },
  });
}

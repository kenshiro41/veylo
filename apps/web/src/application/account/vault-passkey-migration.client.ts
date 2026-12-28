import { assertPasskey, withSessionChange } from "@/application/account/passkeys.client";
import { type VaultAccountKeys } from "@/application/account/vault-account-keys.client";
import { type VaultAccountSession } from "@/application/account/vault-account-session.client";
import {
  createSelfDeviceGrant,
  loadDeviceIdentity,
  registerVerifiedRecoveryPublicKey,
  sealRuntimeVak,
} from "@/application/devices/device-identity.client";
import { type VaultTransitions } from "@/application/lifecycle/vault-transitions.client";
import { type SealedVak, type VaultRuntime, useVault } from "@/application/vault-state.client";
import { api } from "@veylo/api-client";
import { enableDeviceKeyAccess, unwrapAccessKeyWithRecovery } from "@veylo/crypto";
import { type DeviceKeyGrant, type KeyBundle, type Session, requireValue } from "@veylo/shared";
import { type LocalStore } from "@veylo/storage";

type Dependencies = {
  keys: Pick<VaultAccountKeys, "requireKeyChangeCloud">;
  session: Pick<VaultAccountSession, "refreshSession">;
  transition: Pick<VaultTransitions, "assertNotLocked">;
};

type Migration = {
  runtime: VaultRuntime;
  actions: Dependencies;
  recoveryKey: string;
  keyBaseVersion: (store: LocalStore, bundle: KeyBundle) => Promise<number>;
  commitBundle: (
    store: LocalStore,
    bundle: KeyBundle,
    options: { version: number; epoch: number; accountEpoch: number; sealedVak: SealedVak },
  ) => Promise<void>;
};

type MigrationScope = {
  store: LocalStore;
  epoch: number;
  accountEpoch: number;
  session: Session;
};

type RecoveryRegistration = { status: "verified" } | { status: "uncertain"; error: unknown };

function sameApprovedSession(current: Session | null | undefined, expected: Session) {
  return (
    current?.approved === true &&
    current.userId === expected.userId &&
    current.deviceId === expected.deviceId
  );
}

function assertMigrationScope(migration: Migration, scope: MigrationScope) {
  migration.actions.transition.assertNotLocked(scope.epoch);
  if (
    migration.runtime.accountGeneration !== scope.accountEpoch ||
    migration.runtime.store !== scope.store ||
    !sameApprovedSession(useVault.getState().session, scope.session)
  ) {
    throw new Error("端末またはアカウントが変更されました");
  }
}

async function publishMigratedBundle(
  migration: Migration,
  scope: MigrationScope,
  bundle: { previous: KeyBundle; next: KeyBundle; vakBytes: Uint8Array },
) {
  const { store, epoch, accountEpoch, session } = scope;
  const { previous, next, vakBytes } = bundle;
  const baseVersion = await migration.keyBaseVersion(store, previous);
  const identity = await loadDeviceIdentity(store);
  const grants: DeviceKeyGrant[] = [];
  const akv = next.passkeyAccess?.keyVersion ?? 1;
  if (identity?.deviceId === session.deviceId) {
    grants.push(await createSelfDeviceGrant(identity, next.id, vakBytes, akv));
  }
  const sealedVak = await sealRuntimeVak(vakBytes, akv);
  assertMigrationScope(migration, scope);
  const { version } = await api.v1.keys.update({
    bundle: next,
    baseVersion,
    ...(grants.length ? { grants } : {}),
  });
  await migration.commitBundle(store, next, { version, epoch, accountEpoch, sealedVak });
}

async function migrateBundle(migration: Migration, scope: MigrationScope, bundle: KeyBundle) {
  const credential = await assertPasskey(true, scope.store);
  assertMigrationScope(migration, scope);
  if (credential && bundle.passkeyAccess?.credentials.some(({ id }) => id === credential.id)) {
    return bundle;
  }
  const { bundle: next, vakBytes } = await enableDeviceKeyAccess(
    bundle,
    migration.recoveryKey,
    migration.runtime.keys,
    credential,
  );
  try {
    await publishMigratedBundle(migration, scope, { previous: bundle, next, vakBytes });
    return next;
  } finally {
    vakBytes.fill(0);
  }
}

async function registerMigratedRecoveryKey(
  migration: Migration,
  scope: MigrationScope,
  bundle: KeyBundle,
): Promise<RecoveryRegistration | undefined> {
  const session = useVault.getState().session;
  if (session?.hasRecoveryKey && sameApprovedSession(session, scope.session)) return;
  assertMigrationScope(migration, scope);
  const identity = requireValue(await loadDeviceIdentity(scope.store));
  if (identity.deviceId !== scope.session.deviceId) throw new Error("端末が変更されました");
  const vakBytes = await unwrapAccessKeyWithRecovery(bundle, migration.recoveryKey);
  vakBytes.fill(0);
  assertMigrationScope(migration, scope);
  try {
    await registerVerifiedRecoveryPublicKey(identity, scope.session.userId, migration.recoveryKey);
    return { status: "verified" };
  } catch (error) {
    // A failed response can follow a committed registration. Reconcile outside the session lock.
    return { status: "uncertain", error };
  }
}

async function reconcileRecoveryRegistration(
  migration: Migration,
  scope: MigrationScope,
  registration: RecoveryRegistration,
) {
  if (migration.runtime.accountGeneration !== scope.accountEpoch) {
    throw new Error("復旧用認証鍵の登録結果を確認できません。対象のアカウントで確認してください");
  }
  let session: Session | null;
  try {
    session = await migration.actions.session.refreshSession();
  } catch (error) {
    throw new Error("復旧用認証鍵の登録結果を確認できません。再接続して確認してください", {
      cause: error,
    });
  }
  if (
    migration.runtime.accountGeneration !== scope.accountEpoch ||
    !sameApprovedSession(session, scope.session) ||
    session?.hasRecoveryKey === undefined
  ) {
    throw new Error("復旧用認証鍵の登録結果を確認できません。再接続して確認してください");
  }
  if (!session.hasRecoveryKey) {
    if (registration.status === "uncertain") throw registration.error;
    throw new Error("復旧用認証鍵が未登録です。登録を再試行してください");
  }
  if (registration.status === "uncertain") {
    throw new Error(
      "復旧用認証鍵は登録済みですが、入力した復旧キーとの一致を確認できませんでした",
      {
        cause: registration.error,
      },
    );
  }
}

export async function migrateCloudPasskey(migration: Migration) {
  await migration.actions.keys.requireKeyChangeCloud();
  const { runtime } = migration;
  const scope: MigrationScope = {
    store: runtime.requireStore(),
    epoch: runtime.lockGeneration,
    accountEpoch: runtime.accountGeneration,
    session: requireValue(useVault.getState().session),
  };
  const registration = await withSessionChange(async () => {
    assertMigrationScope(migration, scope);
    const bundle = requireValue(await scope.store.bundle());
    if (bundle.id !== scope.session.userId) throw new Error("アカウントと鍵が一致しません");
    const next = await migrateBundle(migration, scope, bundle);
    return registerMigratedRecoveryKey(migration, scope, next);
  });
  if (registration) await reconcileRecoveryRegistration(migration, scope, registration);
}

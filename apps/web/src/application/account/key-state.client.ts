import * as v from "valibot";
import { loadDeviceIdentity } from "@/application/devices/device-identity.client";
import { loadApprovalRequest } from "@/application/devices/device-trust.client";
import {
  PENDING_ROTATION_KEY,
  PENDING_ROTATION_UNVERIFIED_MESSAGE,
  type PendingRotation,
  assertPendingRotationResolved,
  clearPendingRotationIfTerminal,
  parsePendingRotation,
} from "@/application/lifecycle/pending-rotation.client";
import {
  type LifecycleTransition,
  type SealedVak,
  type TransitionKeyGuard,
  type VaultRuntime,
  type VaultState,
  useVault,
} from "@/application/vault-state.client";
import {
  type KeyBundle,
  type KeyResponse,
  keyResponseSchema,
  preservesRecoveryKeys,
  requireValue,
} from "@veylo/shared";
import { type LocalStore, readAccountRegistry } from "@veylo/storage";

export interface KeyStateSnapshot {
  bundle: KeyBundle | undefined;
  keyVersion: number;
  pendingKeys: KeyResponse | undefined;
  pendingRotation: PendingRotation | undefined;
}

export function parsePendingKeys(raw: unknown): KeyResponse | undefined {
  return v.parse(v.optional(keyResponseSchema), raw);
}

export async function readKeyState(store: LocalStore): Promise<KeyStateSnapshot> {
  return store.transaction("r", store.meta, async () => {
    const bundle = await store.bundle();
    const keyVersionMeta = await store.meta.get("keyVersion");
    const pendingKeysMeta = await store.meta.get("pendingKeys");
    const pendingRotationMeta = await store.meta.get(PENDING_ROTATION_KEY);
    return {
      bundle,
      keyVersion: Number(keyVersionMeta?.value ?? 0),
      pendingKeys: parsePendingKeys(pendingKeysMeta?.value),
      pendingRotation: parsePendingRotation(pendingRotationMeta?.value),
    };
  });
}

export function lockedStateFromSnapshot(snapshot?: KeyStateSnapshot) {
  const bundle = snapshot?.bundle;
  const pendingKeys = snapshot?.pendingKeys;
  const phase: "locked" | "setup" = bundle || pendingKeys ? "locked" : "setup";
  return {
    bundle,
    pendingKeys,
    phase,
    items: [],
    selected: null,
    workspaces: [],
    workspaceId: null,
  };
}

export function assertNoUnappliedKeyState(snapshot: {
  pendingKeys: unknown;
  pendingRotation: unknown;
}) {
  if (snapshot.pendingRotation) throw new Error(PENDING_ROTATION_UNVERIFIED_MESSAGE);
  if (snapshot.pendingKeys) throw new Error("クラウドの鍵で保管庫を解除してから復元してください");
}

export function assertRecoveryPaths(local: KeyBundle, remote: KeyBundle) {
  if (local.passkeyAccess) {
    if (!remote.passkeyAccess) throw new Error("パスキー解除から旧形式への変更を拒否しました");
    if ((remote.passkeyAccess.keyVersion ?? 1) < (local.passkeyAccess.keyVersion ?? 1)) {
      throw new Error("鍵バージョンの巻き戻しを検出しました");
    }
  }
  if (!preservesRecoveryKeys(local, remote)) {
    throw new Error("これまでの復旧キーで開ける鍵が同期データにありません");
  }
}

function classifyPendingUpdate(
  existingPending: KeyResponse | undefined,
  remote: KeyResponse,
): "stale" | "same" | "advance" {
  if (!existingPending) return "advance";
  if (remote.version < existingPending.version) return "stale";
  if (remote.version === existingPending.version) {
    if (JSON.stringify(existingPending.bundle) !== JSON.stringify(remote.bundle)) {
      throw new Error("鍵データの差し替えを検出しました");
    }
    return "same";
  }
  if (JSON.stringify(existingPending.bundle) !== JSON.stringify(remote.bundle)) {
    assertRecoveryPaths(existingPending.bundle, remote.bundle);
  }
  return "advance";
}

export async function assertKeyCommitAllowed(params: {
  store: LocalStore;
  bundle: KeyBundle;
  version: number | undefined;
  verified: KeyResponse | undefined;
}) {
  const { store, bundle, version, verified } = params;
  const existingPending = parsePendingKeys((await store.meta.get("pendingKeys"))?.value);
  if (verified) {
    if (JSON.stringify(existingPending) !== JSON.stringify(verified)) {
      throw new Error("別のタブで鍵が更新されました。もう一度解除してください");
    }
  } else if (existingPending) {
    if (version === undefined || version < existingPending.version) {
      throw new Error(
        "別の端末で鍵が更新されました。最新の鍵で保管庫を解除してからやり直してください",
      );
    }
    if (
      version === existingPending.version &&
      JSON.stringify(existingPending.bundle) !== JSON.stringify(bundle)
    ) {
      throw new Error("鍵データの差し替えを検出しました");
    }
  }
  await assertPendingRotationResolved(store, version);
}

async function persistAdvancedRemoteKeys(params: {
  store: LocalStore;
  session: VaultState["session"];
  remote: KeyResponse;
  local: KeyBundle | undefined;
  update: boolean;
}): Promise<boolean> {
  const { store, session, remote, local, update } = params;
  const approval = session ? await loadApprovalRequest(store, session) : undefined;
  const clearedRotation = await clearPendingRotationIfTerminal(store, remote.version);
  if (!approval && JSON.stringify(local) === JSON.stringify(remote.bundle)) {
    if (update) await store.meta.put({ key: "keyVersion", value: remote.version });
    await store.meta.delete("pendingKeys");
    return update || clearedRotation;
  }
  await store.meta.put({ key: "pendingKeys", value: remote });
  return true;
}

function assertBoundAccount(bound: unknown, bundleId: string) {
  if (bound && bound !== bundleId) throw new Error("アカウントと鍵が一致しません");
}

async function assertNotRollback(store: LocalStore, remoteVersion: number) {
  const localVersion = Number((await store.meta.get("keyVersion"))?.value ?? 0);
  if (remoteVersion < localVersion) throw new Error("鍵バージョンの巻き戻しを検出しました");
}

export async function mergeRemoteKeys(params: {
  store: LocalStore;
  session: VaultState["session"];
  remote: KeyResponse;
  validateRemoteBundle: (
    store: LocalStore,
    bundle: KeyBundle,
    version: number,
    local: KeyBundle | undefined,
  ) => Promise<boolean>;
}): Promise<boolean> {
  const { store, session, remote, validateRemoteBundle } = params;
  const local = await store.bundle();
  const bound = session?.userId ?? (await store.meta.get("userId"))?.value;
  assertBoundAccount(bound, remote.bundle.id);
  await assertNotRollback(store, remote.version);
  const existingPending = parsePendingKeys((await store.meta.get("pendingKeys"))?.value);
  const state = classifyPendingUpdate(existingPending, remote);
  if (state !== "advance" && existingPending) {
    return state === "same" ? clearPendingRotationIfTerminal(store, remote.version) : false;
  }
  const update = await validateRemoteBundle(store, remote.bundle, remote.version, local);
  return persistAdvancedRemoteKeys({ store, session, remote, local, update });
}

function sameBundle(a: KeyBundle | undefined, b: KeyBundle | undefined) {
  return JSON.stringify(a) === JSON.stringify(b);
}

function guardInvalidated(snapshot: KeyStateSnapshot, guard: TransitionKeyGuard): boolean {
  if (guard.mode === "pending") {
    if (snapshot.pendingRotation) return true;
    if (!snapshot.pendingKeys) return !sameBundle(snapshot.bundle, guard.bundle);
    return (
      snapshot.pendingKeys.version !== guard.version ||
      !sameBundle(snapshot.pendingKeys.bundle, guard.bundle)
    );
  }
  if (snapshot.pendingKeys) return true;
  if (!guard.allowPendingRotation && snapshot.pendingRotation) return true;
  return Boolean(guard.bundle && snapshot.bundle && !sameBundle(snapshot.bundle, guard.bundle));
}

function shouldInvalidateForKeyState(
  snapshot: KeyStateSnapshot,
  state: Pick<VaultState, "phase" | "bundle">,
  transition: LifecycleTransition | undefined,
): boolean {
  if (state.phase === "open") {
    return guardInvalidated(snapshot, { mode: "committed", bundle: state.bundle });
  }
  return transition?.keyGuard ? guardInvalidated(snapshot, transition.keyGuard) : false;
}

function advanceTransitionKeyGuard(runtime: VaultRuntime, bundle: KeyBundle, lockEpoch?: number) {
  if (lockEpoch === undefined) return;
  const transition = runtime.transition;
  if (!transition?.keyGuard || transition.epoch !== lockEpoch) return;
  transition.keyGuard = { mode: "committed", bundle };
}

export function publishCommittedKeyBundle(params: {
  runtime: VaultRuntime;
  store: LocalStore;
  accountEpoch: number;
  bundle: KeyBundle;
  lockEpoch?: number;
  sealedVak?: SealedVak;
  clearApproval?: boolean;
}): boolean {
  const { runtime, store, accountEpoch, bundle, lockEpoch, sealedVak, clearApproval } = params;
  if (accountEpoch !== runtime.accountGeneration || runtime.store !== store) return false;
  const sameLock = lockEpoch === undefined || lockEpoch === runtime.lockGeneration;
  if (!sameLock && useVault.getState().phase === "open") return false;
  if (sameLock) {
    advanceTransitionKeyGuard(runtime, bundle, lockEpoch);
    if (sealedVak && !runtime.sealedVak) runtime.sealedVak = sealedVak;
  }
  useVault.setState({
    bundle,
    pendingKeys: undefined,
    ...(clearApproval ? { approvalRequest: undefined } : {}),
  });
  return true;
}

function publishKeySnapshot(snapshot: KeyStateSnapshot) {
  useVault.setState((state) => {
    const nextBundle = snapshot.bundle ?? state.bundle;
    if (state.phase === "open") {
      return { bundle: nextBundle, pendingKeys: snapshot.pendingKeys };
    }
    const hasKey = Boolean(nextBundle || snapshot.pendingKeys);
    return {
      bundle: nextBundle,
      pendingKeys: snapshot.pendingKeys,
      phase: state.phase === "setup" && hasKey ? "locked" : state.phase,
    };
  });
}

async function readKeyStateIfOpen(
  runtime: VaultRuntime,
  store: LocalStore,
  accountEpoch: number,
): Promise<KeyStateSnapshot | undefined> {
  try {
    const snapshot = await readKeyState(store);
    if (accountEpoch !== runtime.accountGeneration || runtime.store !== store) return undefined;
    return snapshot;
  } catch (error) {
    if (accountEpoch !== runtime.accountGeneration || runtime.store !== store) return undefined;
    throw error;
  }
}

export async function reconcilePublishedKeyState(params: {
  runtime: VaultRuntime;
  lockVault: () => Promise<void>;
  expectedAccountId?: string;
}) {
  const { runtime, lockVault, expectedAccountId } = params;
  const store = runtime.store;
  if (!store) return;
  if (expectedAccountId && runtime.accountId !== expectedAccountId) return;
  const accountEpoch = runtime.accountGeneration;
  const snapshot = await readKeyStateIfOpen(runtime, store, accountEpoch);
  if (!snapshot) return;
  if (shouldInvalidateForKeyState(snapshot, useVault.getState(), runtime.transition)) {
    await lockVault();
    const latest = await readKeyStateIfOpen(runtime, store, accountEpoch);
    if (latest) publishKeySnapshot(latest);
    return;
  }
  publishKeySnapshot(snapshot);
}

export async function isRegisteredCloudVault(store: LocalStore) {
  const [userId, keyVersion, identity] = await Promise.all([
    store.meta.get("userId"),
    store.meta.get("keyVersion"),
    loadDeviceIdentity(store),
  ]);
  return Boolean(
    userId?.value ||
    keyVersion?.value ||
    identity ||
    readAccountRegistry().accounts.some(
      (item) => item.id === store.accountId && item.kind === "cloud",
    ),
  );
}

export async function assertCommittedKeySnapshot(
  store: LocalStore,
  bundle: KeyBundle,
  assertSameScope: () => void,
) {
  const snapshot = await readKeyState(store);
  assertSameScope();
  if (snapshot.pendingRotation) throw new Error(PENDING_ROTATION_UNVERIFIED_MESSAGE);
  if (snapshot.pendingKeys || JSON.stringify(snapshot.bundle) !== JSON.stringify(bundle)) {
    useVault.setState({ bundle: snapshot.bundle, pendingKeys: snapshot.pendingKeys });
    throw new Error("別のタブで鍵が更新されました。もう一度解除してください");
  }
}

export async function resolveOpenTarget(store: LocalStore, approval?: unknown) {
  const pending = parsePendingKeys((await store.meta.get("pendingKeys"))?.value);
  const { session } = useVault.getState();
  if (approval) return requireValue(pending);
  if (pending && session && (await loadApprovalRequest(store, session))) {
    throw new Error("承認確認情報を入力するか、復旧キーを使ってください");
  }
  return pending;
}

export async function requireCloudForKeyChange(store: LocalStore) {
  const registered = await isRegisteredCloudVault(store);
  const { session } = useVault.getState();
  if ((registered || session) && (!session?.approved || !navigator.onLine)) {
    throw new Error(
      "クラウド登録済みの保管庫の鍵変更には、「アカウントと端末」でログイン・端末承認を行い、オンラインで操作してください",
    );
  }
  if (useVault.getState().pendingKeys) {
    throw new Error("クラウドの鍵で保管庫を解除してから鍵を変更してください");
  }
  return !!session;
}

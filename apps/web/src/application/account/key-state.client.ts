import * as v from "valibot";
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
  type VaultRuntime,
  type VaultState,
  useVault,
} from "@/application/vault-state.client";
import { type KeyBundle, type KeyResponse, keyResponseSchema } from "@veylo/shared";
import { type LocalStore } from "@veylo/storage";

export interface KeyStateSnapshot {
  bundle: KeyBundle | undefined;
  keyVersion: number;
  pendingKeys: KeyResponse | undefined;
  pendingRotation: PendingRotation | undefined;
}

export interface RemoteKeyMergeOutcome {
  changed: boolean;
  snapshot: KeyStateSnapshot;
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

function classifyPendingUpdate(
  existingPending: KeyResponse | undefined,
  remote: KeyResponse,
  assertRecoveryPaths: (local: KeyBundle, remote: KeyBundle) => void,
): "stale" | "same" | "advance" {
  if (!existingPending) return "advance";
  if (remote.version < existingPending.version) return "stale";
  if (remote.version === existingPending.version) {
    if (JSON.stringify(existingPending.bundle) !== JSON.stringify(remote.bundle))
      throw new Error("鍵データの差し替えを検出しました");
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
    if (JSON.stringify(existingPending) !== JSON.stringify(verified))
      throw new Error("別のタブで鍵が更新されました。もう一度解除してください");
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
  localVersion: number;
  update: boolean;
}): Promise<RemoteKeyMergeOutcome> {
  const { store, session, remote, local, localVersion, update } = params;
  const approval = session ? await loadApprovalRequest(store, session) : undefined;
  const clearedRotation = await clearPendingRotationIfTerminal(store, remote.version);
  const pendingRotation = parsePendingRotation((await store.meta.get(PENDING_ROTATION_KEY))?.value);
  if (!approval && JSON.stringify(local) === JSON.stringify(remote.bundle)) {
    if (update) await store.meta.put({ key: "keyVersion", value: remote.version });
    await store.meta.delete("pendingKeys");
    return {
      changed: update || clearedRotation,
      snapshot: {
        bundle: remote.bundle,
        keyVersion: update ? remote.version : localVersion,
        pendingKeys: undefined,
        pendingRotation,
      },
    };
  }
  await store.meta.put({ key: "pendingKeys", value: remote });
  return {
    changed: true,
    snapshot: {
      bundle: local,
      keyVersion: localVersion,
      pendingKeys: remote,
      pendingRotation,
    },
  };
}

async function preserveExistingPending(params: {
  store: LocalStore;
  state: "stale" | "same";
  remoteVersion: number;
  local: KeyBundle | undefined;
  localVersion: number;
  existingPending: KeyResponse;
}): Promise<RemoteKeyMergeOutcome> {
  const { store, state, remoteVersion, local, localVersion, existingPending } = params;
  const cleared =
    state === "same" ? await clearPendingRotationIfTerminal(store, remoteVersion) : false;
  const pendingRotation = parsePendingRotation((await store.meta.get(PENDING_ROTATION_KEY))?.value);
  return {
    changed: cleared,
    snapshot: {
      bundle: local,
      keyVersion: localVersion,
      pendingKeys: existingPending,
      pendingRotation,
    },
  };
}

function assertBoundAccount(bound: unknown, bundleId: string) {
  if (bound && bound !== bundleId) throw new Error("アカウントと鍵が一致しません");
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
  assertRecoveryPaths: (local: KeyBundle, remote: KeyBundle) => void;
}): Promise<RemoteKeyMergeOutcome> {
  const { store, session, remote, validateRemoteBundle, assertRecoveryPaths } = params;
  const local = await store.bundle();
  const bound = session?.userId ?? (await store.meta.get("userId"))?.value;
  assertBoundAccount(bound, remote.bundle.id);
  const localVersion = Number((await store.meta.get("keyVersion"))?.value ?? 0);
  if (remote.version < localVersion) throw new Error("鍵バージョンの巻き戻しを検出しました");
  const existingPending = parsePendingKeys((await store.meta.get("pendingKeys"))?.value);
  const state = classifyPendingUpdate(existingPending, remote, assertRecoveryPaths);
  if (state !== "advance" && existingPending) {
    return preserveExistingPending({
      store,
      state,
      remoteVersion: remote.version,
      local,
      localVersion,
      existingPending,
    });
  }
  const update = await validateRemoteBundle(store, remote.bundle, remote.version, local);
  return persistAdvancedRemoteKeys({ store, session, remote, local, localVersion, update });
}

function sameBundle(a: KeyBundle | undefined, b: KeyBundle | undefined) {
  return JSON.stringify(a) === JSON.stringify(b);
}

function unlockInvalidatedByKeyState(
  snapshot: KeyStateSnapshot,
  target: { bundle: KeyBundle; pendingVersion?: number },
): boolean {
  if (snapshot.pendingRotation) return true;
  if (target.pendingVersion === undefined) {
    return Boolean(snapshot.pendingKeys) || !sameBundle(snapshot.bundle, target.bundle);
  }
  if (!snapshot.pendingKeys) return !sameBundle(snapshot.bundle, target.bundle);
  return (
    snapshot.pendingKeys.version !== target.pendingVersion ||
    !sameBundle(snapshot.pendingKeys.bundle, target.bundle)
  );
}

function transitionInvalidatedByKeyState(
  snapshot: KeyStateSnapshot,
  transition: LifecycleTransition,
): boolean {
  const { target } = transition;
  switch (target.kind) {
    case "unlock":
      return unlockInvalidatedByKeyState(snapshot, target);
    case "restore":
      return Boolean(snapshot.pendingKeys || snapshot.pendingRotation);
    case "rotate":
      return Boolean(snapshot.pendingKeys) || !sameBundle(snapshot.bundle, target.baseBundle);
    case "reconcile":
    case "create":
    case "delete":
      return false;
  }
}

export function shouldInvalidateForKeyState(
  snapshot: KeyStateSnapshot,
  state: Pick<VaultState, "phase" | "bundle">,
  transition: LifecycleTransition | undefined,
): boolean {
  if (state.phase === "open") {
    if (snapshot.pendingKeys || snapshot.pendingRotation) return true;
    if (state.bundle && snapshot.bundle && !sameBundle(snapshot.bundle, state.bundle)) return true;
  }
  return transition ? transitionInvalidatedByKeyState(snapshot, transition) : false;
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

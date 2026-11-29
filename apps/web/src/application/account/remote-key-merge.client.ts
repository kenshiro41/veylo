import { loadApprovalRequest } from "@/application/devices/device-trust.client";
import { clearPendingRotationIfTerminal } from "@/application/lifecycle/pending-rotation.client";
import { type VaultState, useVault } from "@/application/vault-state.client";
import { type KeyBundle, type KeyResponse } from "@veylo/shared";
import { type LocalStore } from "@veylo/storage";

export type RemoteKeyMergeResult =
  | { stale: true; bundle: KeyBundle | undefined; pending: KeyResponse }
  | { stale: false; bundle: KeyBundle | undefined; pending: KeyResponse | undefined };

function assertRemoteVersion(storedVersion: unknown, remoteVersion: number) {
  if (remoteVersion < Number(storedVersion ?? 0))
    throw new Error("鍵バージョンの巻き戻しを検出しました");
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

async function persistAdvancedRemoteKeys(params: {
  store: LocalStore;
  session: VaultState["session"];
  remote: KeyResponse;
  local: KeyBundle | undefined;
  update: boolean;
}): Promise<RemoteKeyMergeResult> {
  const { store, session, remote, local, update } = params;
  const approval = session ? await loadApprovalRequest(store, session) : undefined;
  await clearPendingRotationIfTerminal(store, remote.version);
  if (!approval && JSON.stringify(local) === JSON.stringify(remote.bundle)) {
    if (update) await store.meta.put({ key: "keyVersion", value: remote.version });
    await store.meta.delete("pendingKeys");
    return { stale: false, bundle: remote.bundle, pending: undefined };
  }
  await store.meta.put({ key: "pendingKeys", value: remote });
  return { stale: false, bundle: local, pending: remote };
}

export async function mergeRemoteKeyResponse(params: {
  store: LocalStore;
  session: VaultState["session"];
  remote: KeyResponse;
  pendingKeys: (store: LocalStore) => Promise<KeyResponse | undefined>;
  validateRemoteBundle: (
    store: LocalStore,
    bundle: KeyBundle,
    version: number,
    local: KeyBundle | undefined,
  ) => Promise<boolean>;
  assertRecoveryPaths: (local: KeyBundle, remote: KeyBundle) => void;
}): Promise<RemoteKeyMergeResult> {
  const { store, session, remote, pendingKeys, validateRemoteBundle, assertRecoveryPaths } = params;
  const bound = session?.userId ?? (await store.meta.get("userId"))?.value;
  if (bound && bound !== remote.bundle.id) throw new Error("アカウントと鍵が一致しません");
  const local = await store.bundle();
  const existingPending = await pendingKeys(store);
  assertRemoteVersion((await store.meta.get("keyVersion"))?.value, remote.version);
  const state = classifyPendingUpdate(existingPending, remote, assertRecoveryPaths);
  if (state !== "advance" && existingPending) {
    if (state === "same") await clearPendingRotationIfTerminal(store, remote.version);
    return { stale: state === "stale", bundle: local, pending: existingPending };
  }
  const update = await validateRemoteBundle(store, remote.bundle, remote.version, local);
  return persistAdvancedRemoteKeys({ store, session, remote, local, update });
}

export async function publishRemoteKeyMerge(params: {
  merged: RemoteKeyMergeResult;
  session: VaultState["session"];
  isSameAccount: () => boolean;
  lockVault: () => Promise<void>;
}) {
  const { merged, session, isSameAccount, lockVault } = params;
  if (merged.stale) {
    if (useVault.getState().session === session) {
      useVault.setState((state) => ({
        bundle: merged.bundle ?? state.bundle,
        pendingKeys: merged.pending,
      }));
    }
    return;
  }
  if (!merged.pending) {
    useVault.setState((state) => ({
      bundle: merged.bundle,
      pendingKeys: undefined,
      phase: state.phase === "setup" ? "locked" : state.phase,
    }));
    return;
  }
  if (useVault.getState().phase === "open") await lockVault();
  if (useVault.getState().session === session && isSameAccount()) {
    useVault.setState({
      bundle: merged.bundle ?? useVault.getState().bundle,
      pendingKeys: merged.pending,
      phase: "locked",
    });
  }
}

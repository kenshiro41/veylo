import { api } from "@veylo/api-client";
import { rewrapOwnerWorkspaceRecovery, workspaceCheckpointDigest } from "@veylo/crypto";
import { type KeyBundle, type OwnerRecoveryWrap, requireValue } from "@veylo/shared";
import { type LocalStore } from "@veylo/storage";
import { loadConfirmedWorkspaceCheckpoint } from "./workspace-trust.client";

export async function prepareOwnerRewraps(
  store: LocalStore,
  next: KeyBundle,
  keys: { recoveryKey: string; nextRecoveryKey: string },
) {
  const wraps = await api.v1.workspaces.recovery();
  if (!wraps.length) return;
  const bundle = requireValue(await store.bundle());
  const result: OwnerRecoveryWrap[] = [];
  for (const wrap of wraps) {
    const checkpoint = requireValue(
      await loadConfirmedWorkspaceCheckpoint(store, wrap.workspaceId),
    );
    const confirmedDigest = await workspaceCheckpointDigest(checkpoint);
    if (
      checkpoint.workspaceId !== wrap.workspaceId ||
      checkpoint.keyVersion !== wrap.keyVersion ||
      confirmedDigest !== wrap.checkpointDigest ||
      wrap.recoveryVersion !== (bundle.passkeyAccess?.recoveryVersion ?? 1)
    ) {
      throw new Error("共有鍵の確認情報が一致しません");
    }
    const wrappedKey = await rewrapOwnerWorkspaceRecovery(
      { bundle, checkpoint, confirmedDigest, recoveryKey: keys.recoveryKey },
      wrap.wrappedKey,
      { bundle: next, recoveryKey: keys.nextRecoveryKey },
    );
    result.push({ ...wrap, recoveryVersion: wrap.recoveryVersion + 1, wrappedKey });
  }
  return result;
}

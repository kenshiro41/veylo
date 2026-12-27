import { api, ApiError } from "@veylo/api-client";
import {
  sealOwnerWorkspaceRecovery,
  signRecoveryChallenge,
  rewrapOwnerWorkspaceRecovery,
  workspaceCheckpointDigest,
} from "@veylo/crypto";
import {
  ownerRecoveryTranscript,
  type WorkspaceCheckpoint,
  type KeyBundle,
  type OwnerRecoveryWrap,
  requireValue,
} from "@veylo/shared";
import { MAX_OWNER_RECOVERY_WRAPS } from "@veylo/shared/requests";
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

export async function checkRotationRecovery(
  workspaceId: string,
  baseVersion: number,
  recoveryKey?: string,
) {
  if (baseVersion === 1 && !recoveryKey) return;
  const wraps = await api.v1.workspaces.recovery().catch((error: unknown) => {
    if (!recoveryKey && error instanceof ApiError && error.status === 404) return [];
    throw error;
  });
  const registered = wraps.some((row) => row.workspaceId === workspaceId);
  if (registered && !recoveryKey) {
    throw new Error("登録済みの共有鍵を更新するには復旧キーを入力してください");
  }
  if (!registered && recoveryKey && wraps.length >= MAX_OWNER_RECOVERY_WRAPS) {
    throw new Error("共有鍵の復旧登録が上限に達しました");
  }
}

export async function prepareRotationRecovery(
  bundle: KeyBundle,
  checkpoint: WorkspaceCheckpoint,
  raw: Uint8Array,
  recoveryKey?: string,
) {
  const { workspaceId, keyVersion } = checkpoint;
  if (!recoveryKey) return;
  const checkpointDigest = await workspaceCheckpointDigest(checkpoint);
  const wrappedKey = await sealOwnerWorkspaceRecovery(
    { bundle, checkpoint, recoveryKey, confirmedDigest: checkpointDigest },
    raw,
  );
  const wrap = {
    workspaceId,
    keyVersion,
    checkpointDigest,
    recoveryVersion: bundle.passkeyAccess?.recoveryVersion ?? 1,
    wrappedKey,
  };
  const signature = await signRecoveryChallenge(
    recoveryKey,
    bundle.id,
    ownerRecoveryTranscript(bundle.id, wrap),
  );
  return { wrap, signature };
}

import { api } from "@veylo/api-client";
import {
  verifyWorkspaceCheckpoint,
  verifyWorkspaceTransition,
  workspaceCheckpointDigest,
} from "@veylo/crypto";
import { type WorkspaceCheckpoint } from "@veylo/shared";
import { type LocalStore } from "@veylo/storage";
import {
  loadConfirmedWorkspaceCheckpoint,
  loadStagedWorkspaceRotation,
  loadWorkspaceTrust,
  type VerifiedWorkspaceCheckpoint,
} from "./workspace-trust.client";

type AnchorIdentity = { userId: string; deviceId: string; fingerprint: string };

async function rootFingerprint(
  store: LocalStore,
  checkpoint: WorkspaceCheckpoint,
  identity: AnchorIdentity,
) {
  if (checkpoint.ownerId === identity.userId && checkpoint.ownerDeviceId === identity.deviceId) {
    return identity.fingerprint;
  }
  const pins = await loadWorkspaceTrust(store, checkpoint.workspaceId);
  const pin = pins[checkpoint.ownerDeviceId];
  return pin?.userId === checkpoint.ownerId ? pin.keyFingerprint : undefined;
}

async function verifyRoot(
  store: LocalStore,
  checkpoint: WorkspaceCheckpoint,
  identity: AnchorIdentity,
) {
  const trusted = await rootFingerprint(store, checkpoint, identity);
  if (
    trusted !== checkpoint.ownerKeyFingerprint ||
    typeof checkpoint.previousCheckpointDigest === "string" ||
    checkpoint.retiredDeviceIds?.length ||
    !(await verifyWorkspaceCheckpoint(checkpoint))
  ) {
    throw new Error("共有鍵の信頼起点を確認できません");
  }
  const staged = await loadStagedWorkspaceRotation(store, checkpoint.workspaceId);
  if (
    staged?.checkpoint.keyVersion === checkpoint.keyVersion &&
    (await workspaceCheckpointDigest(staged.checkpoint)) !==
      (await workspaceCheckpointDigest(checkpoint))
  ) {
    throw new Error("共有鍵の初回更新候補が一致しません");
  }
}

async function checkpointPath(
  previous: WorkspaceCheckpoint | undefined,
  next: WorkspaceCheckpoint,
) {
  const chain = [next];
  let current = next;
  while (typeof current.previousCheckpointDigest === "string") {
    if (chain.length >= 4096) throw new Error("共有鍵の履歴が長すぎます");
    if (current.keyVersion <= (previous?.keyVersion ?? 2)) break;
    const prior =
      previous?.keyVersion === current.keyVersion - 1
        ? previous
        : await api.v1.workspaces.checkpoint(next.workspaceId, current.keyVersion - 1);
    if (
      prior.keyVersion !== current.keyVersion - 1 ||
      prior.workspaceId !== next.workspaceId ||
      (await workspaceCheckpointDigest(prior)) !== current.previousCheckpointDigest
    ) {
      throw new Error("共有鍵の履歴が一致しません");
    }
    chain.push(prior);
    current = prior;
  }
  return chain.reverse();
}

export async function verifyReceivedWorkspaceCheckpoint(
  store: LocalStore,
  next: WorkspaceCheckpoint,
  identity: AnchorIdentity,
): Promise<VerifiedWorkspaceCheckpoint> {
  const previous = await loadConfirmedWorkspaceCheckpoint(store, next.workspaceId);
  if (previous && next.keyVersion < previous.keyVersion) {
    throw new Error("共有鍵の巻き戻しを検出しました");
  }
  const chain = await checkpointPath(previous, next);
  const root = chain[0];
  if (previous) {
    if ((await workspaceCheckpointDigest(root)) !== (await workspaceCheckpointDigest(previous))) {
      throw new Error("共有鍵の分岐を検出しました");
    }
  } else {
    await verifyRoot(store, root, identity);
  }
  for (let i = 1; i < chain.length; i++) {
    if (!(await verifyWorkspaceTransition(chain[i - 1], chain[i]))) {
      throw new Error("共有鍵の参加資格の遷移が不正です");
    }
  }
  return { previous, next, chain };
}

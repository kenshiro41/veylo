import * as v from "valibot";
import { api } from "@veylo/api-client";
import {
  verifyWorkspaceCheckpoint,
  verifyOwnerResetTransition,
  verifyWorkspaceTransition,
  workspaceCheckpointDigest,
} from "@veylo/crypto";
import {
  admissionResponses,
  workspaceAdmissionSchema,
  type WorkspaceCheckpoint,
} from "@veylo/shared";
import { type LocalStore } from "@veylo/storage";
import {
  receiptKey,
  loadStagedWorkspaceRotation,
  loadConfirmedWorkspaceCheckpoint,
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
    checkpoint.migrationSignature ||
    checkpoint.ownerReset ||
    checkpoint.admission ||
    checkpoint.retiredDeviceIds?.length ||
    !(await verifyWorkspaceCheckpoint(checkpoint))
  ) {
    throw new Error("共有鍵の信頼起点を確認できません");
  }
}

async function assertCheckpointPredecessor(
  current: WorkspaceCheckpoint,
  prior: WorkspaceCheckpoint,
) {
  if (
    prior.keyVersion !== current.keyVersion - 1 ||
    prior.workspaceId !== current.workspaceId ||
    (await workspaceCheckpointDigest(prior)) !== current.previousCheckpointDigest
  ) {
    throw new Error("共有鍵の履歴が一致しません");
  }
}

async function checkpointPath(
  previous: WorkspaceCheckpoint | undefined,
  next: WorkspaceCheckpoint,
  membershipId: string | undefined,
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
    await assertCheckpointPredecessor(current, prior);
    chain.push(prior);
    // A first admission authenticates its exact predecessor via the local receipt.
    // Returning devices must still connect all the way to their confirmed checkpoint.
    if (
      !previous &&
      current.admission &&
      current.admission.recipient.membershipId === membershipId
    ) {
      break;
    }
    current = prior;
  }
  return chain.toReversed();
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
  if (
    !previous &&
    next.ownerReset &&
    next.ownerId === identity.userId &&
    next.ownerDeviceId === identity.deviceId
  ) {
    return verifyStagedReset(store, next, identity);
  }
  const membershipId = next.recipients.find(
    (r) =>
      r.userId === identity.userId &&
      r.deviceId === identity.deviceId &&
      r.keyFingerprint === identity.fingerprint,
  )?.membershipId;
  const chain = await checkpointPath(previous, next, membershipId);
  const root = chain[0];
  const admissionIndex = await verifyAdmissionAnchor(store, chain, previous, {
    ...identity,
    membershipId,
  });
  if (previous) {
    if ((await workspaceCheckpointDigest(root)) !== (await workspaceCheckpointDigest(previous))) {
      throw new Error("共有鍵の分岐を検出しました");
    }
  } else if (admissionIndex < 1) {
    await verifyRoot(store, root, identity);
  }
  await verifyPath(store, chain, identity, admissionIndex);
  return { previous, next, chain };
}

async function verifyPath(
  store: LocalStore,
  chain: WorkspaceCheckpoint[],
  identity: AnchorIdentity,
  admissionIndex: number,
) {
  for (let i = 1; i < chain.length; i++) {
    // A fresh local admission receipt authenticates its exact predecessor, including
    // the linked history before it. A reset after admission always needs new consent.
    const valid =
      chain[i].ownerReset && i < admissionIndex
        ? await verifyOwnerResetTransition(chain[i - 1], chain[i])
        : await verifyWorkspaceTransition(chain[i - 1], chain[i]);
    if (
      chain[i].migrationSignature &&
      (await rootFingerprint(store, chain[i], identity)) !== chain[i].ownerKeyFingerprint
    ) {
      throw new Error("移行後の所有者端末を照合してください");
    }
    if (!valid) {
      throw new Error("共有鍵の参加資格の遷移が不正です");
    }
  }
}

async function verifyAdmissionAnchor(
  store: LocalStore,
  chain: WorkspaceCheckpoint[],
  previous: WorkspaceCheckpoint | undefined,
  identity: AnchorIdentity & { membershipId: string | undefined },
) {
  const { membershipId } = identity;
  const next = chain[chain.length - 1];
  const continuing = previous?.recipients.some(
    (r) => r.deviceId === identity.deviceId && r.membershipId === membershipId,
  );
  if (continuing) return -1;
  const receipt = v.parse(
    v.optional(workspaceAdmissionSchema),
    membershipId
      ? (await store.meta.get(receiptKey(next.workspaceId, membershipId)))?.value
      : undefined,
  );
  const admitted = chain.findIndex(
    (c) => c.admission && c.admission.recipient.membershipId === membershipId,
  );
  if (admitted >= 0 || receipt) {
    if (
      !receipt ||
      admitted < 1 ||
      !admissionResponses(chain[admitted].admission).some(
        (response) => JSON.stringify(response) === JSON.stringify(receipt),
      ) ||
      receipt.recipient.deviceId !== identity.deviceId ||
      receipt.recipient.userId !== identity.userId ||
      receipt.recipient.keyFingerprint !== identity.fingerprint
    ) {
      throw new Error("この端末で承認した参加要求と一致しません");
    }
  }
  return receipt ? admitted : -1;
}
async function verifyStagedReset(
  store: LocalStore,
  next: WorkspaceCheckpoint,
  identity: AnchorIdentity,
) {
  const staged = await loadStagedWorkspaceRotation(store, next.workspaceId);
  if (
    !staged?.recovery ||
    next.ownerKeyFingerprint !== identity.fingerprint ||
    staged.checkpoint.signature !== next.signature ||
    (await workspaceCheckpointDigest(staged.checkpoint)) !== (await workspaceCheckpointDigest(next))
  ) {
    throw new Error("この端末で承認した復旧処理と一致しません");
  }
  const prior = await api.v1.workspaces.checkpoint(next.workspaceId, next.keyVersion - 1);
  if (!(await verifyOwnerResetTransition(prior, next))) {
    throw new Error("共有鍵の復旧履歴が一致しません");
  }
  return { previous: undefined, next, chain: [prior, next] };
}

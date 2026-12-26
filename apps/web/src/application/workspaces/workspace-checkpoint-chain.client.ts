import * as v from "valibot";
import { api } from "@veylo/api-client";
import {
  verifyWorkspaceCheckpoint,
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
  const chain = await checkpointPath(previous, next);
  const root = chain[0];
  const anchored = await verifyAdmissionAnchor(store, chain, previous, identity);
  if (previous) {
    if ((await workspaceCheckpointDigest(root)) !== (await workspaceCheckpointDigest(previous))) {
      throw new Error("共有鍵の分岐を検出しました");
    }
  } else if (!anchored) {
    await verifyRoot(store, root, identity);
  }
  for (let i = 1; i < chain.length; i++) {
    if (!(await verifyWorkspaceTransition(chain[i - 1], chain[i]))) {
      throw new Error("共有鍵の参加資格の遷移が不正です");
    }
  }
  return { previous, next, chain };
}

async function verifyAdmissionAnchor(
  store: LocalStore,
  chain: WorkspaceCheckpoint[],
  previous: WorkspaceCheckpoint | undefined,
  identity: AnchorIdentity,
) {
  const next = chain[chain.length - 1];
  const member = next.recipients.find(
    (r) =>
      r.userId === identity.userId &&
      r.deviceId === identity.deviceId &&
      r.keyFingerprint === identity.fingerprint,
  );
  const receipt = v.parse(
    v.optional(workspaceAdmissionSchema),
    member
      ? (await store.meta.get(receiptKey(next.workspaceId, member.membershipId)))?.value
      : undefined,
  );
  const admitted = chain.findIndex(
    (c) => c.admission && c.admission.recipient.membershipId === member?.membershipId,
  );
  const continuing = previous?.recipients.some(
    (r) => r.deviceId === identity.deviceId && r.membershipId === member?.membershipId,
  );
  if (!continuing && (admitted >= 0 || receipt)) {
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
    // The independently received offer pins the exact predecessor, including its signer set.
    if (!previous) chain.splice(0, admitted - 1);
  }
  return Boolean(receipt);
}

import * as v from "valibot";
import {
  type KeyBundle,
  type Workspace,
  type WorkspaceCheckpoint,
  requireValue,
  keyBundleSchema,
  historicalCheckpointSchema,
} from "@veylo/shared";
import { openKeyHistory } from "./key-history";
import { aes, decode, encoder, open, seal, type Unlocked } from "./primitives";
import { unwrapAccessKeyWithRecovery } from "./vault-access";
import { verifyHistoricalCheckpoint, workspaceCheckpointDigest } from "./workspace-grants";
import { wrapWorkspaceKey, decryptWorkspaceName, type WorkspaceHistoryReader } from "./workspaces";

type OwnerRecovery = {
  bundle: KeyBundle;
  recoveryKey: string;
  checkpoint: WorkspaceCheckpoint;
  // Obtained independently of the recovery response, never from the supplied checkpoint.
  confirmedDigest: string;
};

async function recoveryContext(params: OwnerRecovery) {
  const { recoveryKey, confirmedDigest } = params;
  const checkpoint = v.parse(historicalCheckpointSchema, params.checkpoint);
  const bundle = v.parse(keyBundleSchema, params.bundle);
  const { workspaceId, ownerId, keyVersion, historyDigest, suite } = checkpoint;
  if (
    bundle.id !== ownerId ||
    !(await verifyHistoricalCheckpoint(checkpoint)) ||
    (await workspaceCheckpointDigest(checkpoint)) !== confirmedDigest
  ) {
    throw new Error("所有者または共有鍵の確認情報が一致しません");
  }
  // Check the current recovery secret before creating a wrap. Never use the VAK as its key.
  const vak = await unwrapAccessKeyWithRecovery(bundle, recoveryKey);
  vak.fill(0);
  const version = requireValue(bundle.passkeyAccess).recoveryVersion ?? 1;
  const aad = JSON.stringify([
    "veylo",
    1,
    "workspace-recovery",
    suite,
    ownerId,
    version,
    workspaceId,
    keyVersion,
    historyDigest,
    confirmedDigest,
  ]);
  const secret = decode(recoveryKey.trim());
  try {
    const root = await crypto.subtle.importKey("raw", secret, "HKDF", false, ["deriveKey"]);
    const key = await crypto.subtle.deriveKey(
      {
        name: "HKDF",
        hash: "SHA-256",
        salt: encoder.encode("veylo:workspace-recovery:1"),
        info: encoder.encode(aad),
      },
      root,
      { name: "AES-GCM", length: 256 },
      false,
      ["encrypt", "decrypt"],
    );
    return { key, aad, checkpoint };
  } finally {
    secret.fill(0);
  }
}

async function checkedWorkspaceKey(checkpoint: WorkspaceCheckpoint, raw: Uint8Array) {
  if (raw.length !== 32) throw new Error("共有鍵の長さが不正です");
  const key = await aes(raw);
  await decryptWorkspaceName(key, {
    id: checkpoint.workspaceId,
    ownerId: checkpoint.ownerId,
    metadata: checkpoint.metadata,
  });
  return key;
}

export async function sealOwnerWorkspaceRecovery(params: OwnerRecovery, raw: Uint8Array) {
  const bytes = new Uint8Array(raw);
  try {
    const { key, aad, checkpoint } = await recoveryContext(params);
    await checkedWorkspaceKey(checkpoint, bytes);
    return await seal(key, bytes, aad);
  } finally {
    bytes.fill(0);
  }
}

// Return isolated decryption keys only. A recovered account still needs device re-verification.
export async function openOwnerWorkspaceRecovery(
  params: OwnerRecovery,
  envelope: unknown,
  load: WorkspaceHistoryReader,
): Promise<Unlocked> {
  return withVerifiedWorkspaceKey(params, envelope, load, (keys) => keys);
}

async function withVerifiedWorkspaceKey<T>(
  params: OwnerRecovery,
  envelope: unknown,
  load: WorkspaceHistoryReader,
  consume: (keys: Unlocked, raw: Uint8Array) => T | Promise<T>,
): Promise<T> {
  const { key, aad, checkpoint } = await recoveryContext(params);
  const raw = await open(key, envelope, aad);
  try {
    const current = await checkedWorkspaceKey(checkpoint, raw);
    const { workspaceId, keyVersion, historyDigest } = checkpoint;
    const history = await openKeyHistory(
      current,
      { kind: "workspace", vaultId: workspaceId },
      { keyVersion, digest: historyDigest },
      (head) => load(workspaceId, head),
    );
    const keys: Unlocked = new Map([
      [workspaceId, current],
      [`${workspaceId}:${keyVersion}`, current],
    ]);
    for (const [version, retired] of history) keys.set(`${workspaceId}:${version}`, retired);
    return await consume(keys, raw);
  } finally {
    raw.fill(0);
  }
}

// This access envelope is temporary and must never be published or cached as a device grant.
export async function recoverOwnerWorkspaceForRotation(
  params: OwnerRecovery,
  envelope: unknown,
  load: WorkspaceHistoryReader,
  { workspace, personalKeys }: { workspace: Workspace; personalKeys: Unlocked },
) {
  const { checkpoint, bundle } = params;
  if (
    workspace.id !== checkpoint.workspaceId ||
    workspace.ownerId !== bundle.id ||
    workspace.history?.head.digest !== checkpoint.historyDigest ||
    workspace.keyVersion !== checkpoint.keyVersion ||
    !checkpoint.members.some(
      (m) =>
        m.userId === bundle.id &&
        m.membershipId === workspace.membershipId &&
        m.role === workspace.role,
    )
  ) {
    throw new Error("共有鍵の復旧対象が一致しません");
  }
  return withVerifiedWorkspaceKey(params, envelope, load, async (restored, raw) => {
    const access = await wrapWorkspaceKey(
      bundle,
      personalKeys,
      workspace.id,
      raw,
      workspace.history,
      workspace.membershipId,
    );
    return { workspace: { ...workspace, access }, keys: new Map([...personalKeys, ...restored]) };
  });
}

export async function rewrapOwnerWorkspaceRecovery(
  params: OwnerRecovery,
  envelope: unknown,
  next: Pick<OwnerRecovery, "bundle" | "recoveryKey">,
) {
  const version = requireValue(params.bundle.passkeyAccess).recoveryVersion ?? 1;
  if (
    next.bundle.id !== params.bundle.id ||
    next.bundle.passkeyAccess?.recoveryVersion !== version + 1 ||
    next.recoveryKey.trim() === params.recoveryKey.trim()
  ) {
    throw new Error("所有者の復旧キーの世代が一致しません");
  }
  const replacement = {
    ...params,
    bundle: v.parse(keyBundleSchema, next.bundle),
    recoveryKey: next.recoveryKey,
  };
  const { key, aad, checkpoint } = await recoveryContext(params);
  const raw = await open(key, envelope, aad);
  try {
    return await sealOwnerWorkspaceRecovery({ ...replacement, checkpoint }, raw);
  } finally {
    raw.fill(0);
  }
}

import { buildDeviceProof, loadDeviceIdentity } from "@/application/devices/device-identity.client";
import { api } from "@veylo/api-client";
import {
  type Unlocked,
  type WorkspaceHistoryReader,
  decryptWorkspaceName,
  openWorkspaceKeyGrant,
  previousWorkspaceNameKeys,
  unlockWorkspaces,
  wrapWorkspaceKey,
} from "@veylo/crypto";
import {
  WORKSPACE_GRANT_SUITE,
  type KeyBundle,
  requireValue,
  type Workspace,
  type WorkspaceKeyGrant,
  type WorkspaceCheckpoint,
} from "@veylo/shared";
import { type KeyHistoryHead } from "@veylo/shared/key-history";
import { type LocalStore } from "@veylo/storage";
import { verifyReceivedWorkspaceCheckpoint } from "./workspace-checkpoint-chain.client";
import { assertWorkspaceHistoryContinues } from "./workspace-list.client";
import {
  loadConfirmedWorkspaceCheckpoint,
  type VerifiedWorkspaceCheckpoint,
} from "./workspace-trust.client";

const PENDING_WORKSPACE_LABEL = "鍵の更新待ちワークスペース";
const historyRef = (id: string, head: KeyHistoryHead) =>
  JSON.stringify([id, head.keyVersion, head.digest]);

export function workspaceGrantSessionDeviceId(
  session: { approved: boolean; deviceId: string } | null,
) {
  return session?.approved && navigator.onLine ? session.deviceId : undefined;
}

function grantMatchesWorkspace(workspace: Workspace, grant: WorkspaceKeyGrant) {
  return (
    grant.checkpoint.workspaceId === workspace.id &&
    grant.checkpoint.ownerId === workspace.ownerId &&
    grant.membershipId === workspace.membershipId &&
    grant.keyVersion === workspace.keyVersion &&
    grant.historyDigest === workspace.history?.head.digest
  );
}

function matchingCachedGrant(workspace: Workspace, cached: Workspace[], deviceId: string) {
  return cached.find(
    (entry) =>
      entry.id === workspace.id &&
      entry.ownerId === workspace.ownerId &&
      entry.membershipId === workspace.membershipId &&
      entry.role === workspace.role &&
      entry.keyVersion === workspace.keyVersion &&
      entry.history?.head.digest === workspace.history?.head.digest &&
      entry.grantDeviceId === deviceId &&
      entry.access,
  );
}

async function claimWorkspaceGrant(params: {
  workspace: Workspace;
  store: LocalStore;
  bundle: KeyBundle;
  keys: Unlocked;
  identity: NonNullable<Awaited<ReturnType<typeof loadDeviceIdentity>>>;
  isCurrent: () => boolean;
  verified: Map<string, VerifiedWorkspaceCheckpoint>;
}): Promise<Workspace> {
  const { workspace, store, bundle, keys, identity, isCurrent, verified } = params;
  const { challenge } = await api.v1.workspaces.grantOptions(workspace.id);
  const deviceProof = await buildDeviceProof(identity, "workspace-grant", challenge);
  const { grant } = await api.v1.workspaces.claimGrant(workspace.id, { deviceProof });
  const { checkpoint } = grant;
  if (!isCurrent() || !grantMatchesWorkspace(workspace, grant)) {
    return { ...workspace, keyPending: true };
  }
  const confirmation = await verifyReceivedWorkspaceCheckpoint(store, checkpoint, {
    userId: bundle.id,
    deviceId: identity.deviceId,
    fingerprint: identity.fingerprint,
  });
  const opened = await openWorkspaceKeyGrant({
    grant,
    targetUserId: bundle.id,
    targetDevice: identity,
    pinnedOwnerKeyFingerprint: checkpoint.ownerKeyFingerprint,
  });
  try {
    if (opened.role !== workspace.role) return { ...workspace, keyPending: true };
    const access = await wrapWorkspaceKey(
      bundle,
      keys,
      workspace.id,
      opened.rawKey,
      workspace.history,
      workspace.membershipId,
    );
    if (!isCurrent()) return { ...workspace, keyPending: true };
    verified.set(workspace.id, confirmation);
    return { ...workspace, access, grantDeviceId: identity.deviceId };
  } finally {
    opened.rawKey.fill(0);
  }
}

function cachedGrantMatchesCheckpoint(
  confirmed: WorkspaceCheckpoint | undefined,
  workspace: Workspace,
  identity: NonNullable<Awaited<ReturnType<typeof loadDeviceIdentity>>>,
) {
  return (
    confirmed?.workspaceId === workspace.id &&
    confirmed.ownerId === workspace.ownerId &&
    confirmed.keyVersion === workspace.keyVersion &&
    confirmed.historyDigest === workspace.history?.head.digest &&
    confirmed.recipients.some(
      (device) =>
        device.deviceId === identity.deviceId &&
        device.keyFingerprint === identity.fingerprint &&
        device.membershipId === workspace.membershipId &&
        device.role === workspace.role,
    )
  );
}

async function claimOrWait(
  workspace: Workspace,
  params: Omit<Parameters<typeof claimWorkspaceGrant>[0], "workspace" | "identity">,
  cached: Workspace[],
  identity: Awaited<ReturnType<typeof loadDeviceIdentity>> | null,
): Promise<Workspace> {
  if (
    !identity ||
    cached.some(
      (entry) =>
        entry.id === workspace.id && entry.revoked && entry.membershipId === workspace.membershipId,
    )
  ) {
    return { ...workspace, keyPending: true };
  }
  const known = matchingCachedGrant(workspace, cached, identity.deviceId);
  const confirmed = await loadConfirmedWorkspaceCheckpoint(params.store, workspace.id);
  const prior =
    confirmed && confirmed.suite !== WORKSPACE_GRANT_SUITE
      ? (await params.store.meta.get(`previous-fingerprint:${identity.fingerprint}`))?.value
      : undefined;
  const cachedIdentity = typeof prior === "string" ? { ...identity, fingerprint: prior } : identity;
  if (known && cachedGrantMatchesCheckpoint(confirmed, workspace, cachedIdentity)) {
    return { ...workspace, access: known.access, grantDeviceId: known.grantDeviceId };
  }
  try {
    return await claimWorkspaceGrant({ ...params, workspace, identity });
  } catch {
    return { ...workspace, keyPending: true };
  }
}

export async function claimPendingWorkspaceGrants(params: {
  sessionDeviceId: string | undefined;
  store: LocalStore;
  bundle: KeyBundle;
  keys: Unlocked;
  list: Workspace[];
  cached: Workspace[];
  isCurrent: () => boolean;
  verified: Map<string, VerifiedWorkspaceCheckpoint>;
}): Promise<Workspace[]> {
  const { sessionDeviceId, store, bundle, keys, list, cached, isCurrent, verified } = params;
  const localIdentity = sessionDeviceId ? await loadDeviceIdentity(store) : null;
  const identity = localIdentity?.deviceId === sessionDeviceId ? localIdentity : null;
  const next: Workspace[] = [];
  for (const workspace of list) {
    if (!isCurrent()) return next;
    if (!workspace.grantRequired || workspace.revoked) {
      const confirmed =
        !workspace.revoked && (await loadConfirmedWorkspaceCheckpoint(store, workspace.id));
      next.push(
        confirmed
          ? { ...workspace, grantRequired: true, keyPending: true, access: undefined }
          : workspace,
      );
      continue;
    }
    next.push(
      await claimOrWait(workspace, { store, bundle, keys, isCurrent, verified }, cached, identity),
    );
  }
  return next;
}

async function decryptWorkspaceEntry(params: {
  w: Workspace;
  bundle: KeyBundle;
  currentKeys: Unlocked;
  cached: Workspace[];
  names: { failed: boolean };
}) {
  const { w, bundle, currentKeys, cached, names } = params;
  if (w.keyPending) return { ...w, name: PENDING_WORKSPACE_LABEL };
  const previousKeys = previousWorkspaceNameKeys(currentKeys, bundle, w);
  const previous = cached.find((c) => c.id === w.id && c.ownerId === w.ownerId);
  for (const candidate of previous ? [w, { ...w, metadata: previous.metadata }] : [w]) {
    try {
      const name = await decryptWorkspaceName(
        requireValue(currentKeys.get(w.id)),
        candidate,
        previousKeys,
      );
      return { ...candidate, name };
    } catch {
      names.failed = true;
    }
  }
  return { ...w, name: "名前を復号できないワークスペース" };
}

async function unlockGrantedWorkspace(params: {
  workspace: Workspace;
  bundle: KeyBundle;
  currentKeys: Unlocked;
  cached: Workspace[];
  loadHistory: WorkspaceHistoryReader;
}) {
  const { workspace, bundle, currentKeys, cached, loadHistory } = params;
  if (workspace.keyPending) return workspace;
  const candidate = new Map(currentKeys);
  const visited = new Set<string>();
  try {
    await unlockWorkspaces(candidate, bundle, [workspace], (id, head) => {
      visited.add(historyRef(id, head));
      return loadHistory(id, head);
    });
    assertWorkspaceHistoryContinues([workspace], cached, (id, head) =>
      visited.has(historyRef(id, head)),
    );
    for (const [id, key] of candidate) currentKeys.set(id, key);
    return workspace;
  } catch {
    return { ...workspace, access: undefined, grantDeviceId: undefined, keyPending: true };
  }
}

export async function unlockAndNameWorkspaces(params: {
  bundle: KeyBundle;
  currentKeys: Unlocked;
  list: Workspace[];
  cached: Workspace[];
  loadHistory: WorkspaceHistoryReader;
}) {
  const { bundle, currentKeys, list, cached, loadHistory } = params;
  const legacy = list.filter((workspace) => !workspace.grantRequired || workspace.revoked);
  await unlockWorkspaces(currentKeys, bundle, legacy, loadHistory);
  const names = { failed: false };
  const workspaces: (Workspace & { name: string })[] = [];
  for (const entry of list) {
    if (entry.revoked) continue;
    const w = entry.grantRequired
      ? await unlockGrantedWorkspace({ workspace: entry, bundle, currentKeys, cached, loadHistory })
      : entry;
    workspaces.push(await decryptWorkspaceEntry({ w, bundle, currentKeys, cached, names }));
  }
  return { workspaces, namesFailed: names.failed };
}

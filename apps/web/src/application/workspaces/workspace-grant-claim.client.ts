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
  workspaceCheckpointDigest,
} from "@veylo/crypto";
import {
  type KeyBundle,
  requireValue,
  type Workspace,
  type WorkspaceKeyGrant,
} from "@veylo/shared";
import { type KeyHistoryHead } from "@veylo/shared/key-history";
import { type LocalStore } from "@veylo/storage";
import { assertWorkspaceHistoryContinues } from "./workspace-list.client";
import { loadAuthorizedWorkspaceRotation, loadWorkspaceTrust } from "./workspace-trust.client";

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

async function matchesAuthorizedRotation(
  store: LocalStore,
  workspaceId: string,
  checkpoint: WorkspaceKeyGrant["checkpoint"],
) {
  const authorized = await loadAuthorizedWorkspaceRotation(store, workspaceId);
  return (
    !authorized ||
    (await workspaceCheckpointDigest(checkpoint)) ===
      (await workspaceCheckpointDigest(authorized.checkpoint))
  );
}

async function claimWorkspaceGrant(params: {
  workspace: Workspace;
  store: LocalStore;
  bundle: KeyBundle;
  keys: Unlocked;
  identity: NonNullable<Awaited<ReturnType<typeof loadDeviceIdentity>>>;
  isCurrent: () => boolean;
}): Promise<Workspace> {
  const { workspace, store, bundle, keys, identity, isCurrent } = params;
  const { challenge } = await api.v1.workspaces.grantOptions(workspace.id);
  const deviceProof = await buildDeviceProof(identity, "workspace-grant", challenge);
  const { grant } = await api.v1.workspaces.claimGrant(workspace.id, { deviceProof });
  const { checkpoint } = grant;
  if (!isCurrent() || !grantMatchesWorkspace(workspace, grant)) {
    return { ...workspace, keyPending: true };
  }
  if (!(await matchesAuthorizedRotation(store, workspace.id, checkpoint))) {
    return { ...workspace, keyPending: true };
  }
  const trust = await loadWorkspaceTrust(store, workspace.id);
  const pin = trust[checkpoint.ownerDeviceId];
  const ownerFingerprint =
    checkpoint.ownerId === bundle.id && checkpoint.ownerDeviceId === identity.deviceId
      ? identity.fingerprint
      : pin?.userId === workspace.ownerId
        ? pin.keyFingerprint
        : undefined;
  if (!ownerFingerprint) return { ...workspace, keyPending: true };
  const opened = await openWorkspaceKeyGrant({
    grant,
    targetUserId: bundle.id,
    targetDevice: identity,
    pinnedOwnerKeyFingerprint: ownerFingerprint,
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
    return { ...workspace, access, grantDeviceId: identity.deviceId };
  } finally {
    opened.rawKey.fill(0);
  }
}

async function claimOrWait(
  workspace: Workspace,
  params: Omit<Parameters<typeof claimWorkspaceGrant>[0], "workspace" | "identity">,
  cached: Workspace[],
  identity: Awaited<ReturnType<typeof loadDeviceIdentity>> | null,
): Promise<Workspace> {
  if (!identity || cached.some((entry) => entry.id === workspace.id && entry.revoked)) {
    return { ...workspace, keyPending: true };
  }
  const known = matchingCachedGrant(workspace, cached, identity.deviceId);
  if (known) return { ...workspace, access: known.access, grantDeviceId: known.grantDeviceId };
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
}): Promise<Workspace[]> {
  const { sessionDeviceId, store, bundle, keys, list, cached, isCurrent } = params;
  if (!list.some((workspace) => workspace.grantRequired && !workspace.revoked)) return list;
  const localIdentity = sessionDeviceId ? await loadDeviceIdentity(store) : null;
  const identity = localIdentity?.deviceId === sessionDeviceId ? localIdentity : null;
  const next: Workspace[] = [];
  for (const workspace of list) {
    if (!isCurrent()) return next;
    if (!workspace.grantRequired || workspace.revoked) {
      next.push(workspace);
      continue;
    }
    next.push(await claimOrWait(workspace, { store, bundle, keys, isCurrent }, cached, identity));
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

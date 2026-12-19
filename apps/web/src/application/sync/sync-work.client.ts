import type { StreamUpdate, Workspace } from "@veylo/shared";

export type SyncWork = {
  verifySession?: boolean;
  keys?: boolean;
  workspaces?: boolean;
  workspaceList?: Workspace[];
  pull?: boolean;
  push?: boolean;
  cursor?: number;
  page?: boolean;
  hydrate?: string[];
  updates?: { vaultId: string; update: StreamUpdate }[];
};

export function hasPendingSyncWork(work: SyncWork) {
  return [
    work.verifySession,
    work.keys,
    work.workspaces,
    work.pull,
    work.push,
    work.cursor,
    work.page,
    work.hydrate?.length,
    work.updates?.length,
  ].some(Boolean);
}

export function mergeSyncWork(pending: SyncWork, work: SyncWork): SyncWork {
  const updates = [...(pending.updates ?? []), ...(work.updates ?? [])];
  return {
    ...mergeMetadataWork(pending, work),
    ...mergeStreamWork(pending, work, updates.length > 100),
    updates: updates.slice(-100),
  };
}
function mergeStreamWork(pending: SyncWork, work: SyncWork, overflow: boolean) {
  return {
    pull: pending.pull || work.pull || overflow,
    push: pending.push || work.push,
    cursor: Math.max(pending.cursor ?? 0, work.cursor ?? 0),
    page: pending.page || work.page,
    hydrate: [...new Set([...(pending.hydrate ?? []), ...(work.hydrate ?? [])])],
  };
}
function mergeMetadataWork(pending: SyncWork, work: SyncWork) {
  return {
    verifySession: pending.verifySession || work.verifySession,
    keys: pending.keys || work.keys,
    workspaces: pending.workspaces || work.workspaces,
    workspaceList: work.workspaces ? work.workspaceList : pending.workspaceList,
  };
}

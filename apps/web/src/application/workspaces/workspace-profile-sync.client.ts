import * as v from "valibot";
import { readPersonalAvatarBytes } from "@/application/account/account-avatar.client";
import {
  isActiveApprovedCloudVault,
  makeVaultGuard,
} from "@/application/account/vault-guard.client";
import {
  type ProfileSyncStatus,
  type VaultRuntime,
  useVault,
} from "@/application/vault-state.client";
import { api, ApiError } from "@veylo/api-client";
import {
  encryptWorkspaceMemberAvatar,
  encryptWorkspaceMemberProfile,
  workspaceProfileKeySlot,
} from "@veylo/crypto";
import { type AvatarMimeType, type Workspace } from "@veylo/shared";
import { checkedObject } from "@veylo/shared/validation";
import { type LocalStore } from "@veylo/storage";

const SYNC_RECORD_PREFIX = "workspace-profile-sync:";
const MAX_CONFLICT_RETRIES = 2;
const IDLE_STATUS: ProfileSyncStatus = {
  state: "idle",
  syncedCount: 0,
  totalCount: 0,
  failedCount: 0,
};

const syncRecordSchema = checkedObject({
  keyVersion: v.pipe(v.number(), v.safeInteger(), v.minValue(1)),
  revision: v.pipe(v.number(), v.safeInteger(), v.minValue(1)),
  profileDigest: v.pipe(v.string(), v.regex(/^[0-9a-f]{64}$/u)),
});
type SyncRecord = v.InferOutput<typeof syncRecordSchema>;

const conflictBodySchema = checkedObject({
  error: v.literal("PROFILE_CONFLICT"),
  revision: v.pipe(v.number(), v.safeInteger(), v.minValue(1)),
  keyVersion: v.pipe(v.number(), v.safeInteger(), v.minValue(1)),
});

type AvatarInput = { mimeType: AvatarMimeType; bytes: Uint8Array<ArrayBuffer> } | null;

async function computeProfileDigest(
  displayName: string | undefined,
  avatar: AvatarInput,
): Promise<string> {
  const nameBytes = new TextEncoder().encode(displayName ?? "");
  const mimeBytes = new TextEncoder().encode(avatar?.mimeType ?? "");
  const avatarBytes = avatar?.bytes ?? new Uint8Array(0);
  const combined = new Uint8Array(nameBytes.length + 1 + mimeBytes.length + 1 + avatarBytes.length);
  combined.set(nameBytes, 0);
  combined[nameBytes.length] = 0;
  combined.set(mimeBytes, nameBytes.length + 1);
  combined[nameBytes.length + 1 + mimeBytes.length] = 0;
  combined.set(avatarBytes, nameBytes.length + 2 + mimeBytes.length);
  try {
    const digest = await crypto.subtle.digest("SHA-256", combined);
    return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join(
      "",
    );
  } finally {
    combined.fill(0);
  }
}

async function readSyncRecord(
  store: LocalStore,
  workspaceId: string,
): Promise<SyncRecord | undefined> {
  try {
    const parsed = v.safeParse(
      v.optional(syncRecordSchema),
      (await store.meta.get(`${SYNC_RECORD_PREFIX}${workspaceId}`))?.value,
    );
    return parsed.success ? parsed.output : undefined;
  } catch {
    return undefined;
  }
}

function eligibleSharedWorkspaces(runtime: VaultRuntime, workspaces: Workspace[]): Workspace[] {
  return workspaces.filter((workspace) => {
    const isShared = Boolean(workspace.access || workspace.grantRequired);
    if (!isShared || workspace.revoked || workspace.rotationPending || workspace.keyPending) {
      return false;
    }
    return runtime.keys.has(workspaceProfileKeySlot(workspace.id, workspace.keyVersion ?? 1));
  });
}

function extractConflictRevision(error: unknown, keyVersion: number): number | undefined {
  if (!(error instanceof ApiError) || error.status !== 409) return undefined;
  const conflict = v.safeParse(conflictBodySchema, error.data);
  if (!conflict.success || conflict.output.keyVersion !== keyVersion) return undefined;
  return conflict.output.revision;
}

async function encryptAndUploadProfile(params: {
  runtime: VaultRuntime;
  workspaceId: string;
  userId: string;
  keyVersion: number;
  baseRevision: number;
  displayName: string | undefined;
  avatar: AvatarInput;
  isCurrent: () => boolean;
}): Promise<{ ok: true; revision: number } | { ok: false; retryRevision?: number }> {
  const { runtime, workspaceId, userId, keyVersion, baseRevision, displayName, avatar, isCurrent } =
    params;
  const revision = baseRevision + 1;
  const avatarId = avatar ? crypto.randomUUID() : undefined;
  const ciphertext = await encryptWorkspaceMemberProfile(
    runtime.keys,
    { workspaceId, userId, keyVersion, revision },
    {
      ...(displayName ? { displayName } : {}),
      ...(avatar && avatarId ? { avatarId, avatarMime: avatar.mimeType } : {}),
    },
  );
  const encryptedAvatar =
    avatar && avatarId
      ? await encryptWorkspaceMemberAvatar(
          runtime.keys,
          { workspaceId, userId, keyVersion, revision },
          avatar.bytes,
          avatarId,
        )
      : null;
  if (!isCurrent()) return { ok: false };
  try {
    const response = await api.v1.workspaces.profile.update(workspaceId, {
      keyVersion,
      baseRevision,
      revision,
      ciphertext,
      avatar: encryptedAvatar,
    });
    return { ok: true, revision: response.revision };
  } catch (error) {
    return { ok: false, retryRevision: extractConflictRevision(error, keyVersion) };
  }
}

async function syncSingleWorkspaceProfile(params: {
  runtime: VaultRuntime;
  store: LocalStore;
  workspace: Workspace;
  userId: string;
  displayName: string | undefined;
  avatar: AvatarInput;
  profileDigest: string;
  isCurrent: () => boolean;
}): Promise<"synced" | "skipped" | "failed"> {
  const { runtime, store, workspace, userId, displayName, avatar, profileDigest, isCurrent } =
    params;
  const keyVersion = workspace.keyVersion ?? 1;
  const existing = await readSyncRecord(store, workspace.id);
  if (!existing && !displayName && !avatar) return "skipped";
  if (existing?.keyVersion === keyVersion && existing.profileDigest === profileDigest) {
    return "skipped";
  }
  let baseRevision = existing?.revision ?? 0;
  for (let attempt = 0; attempt <= MAX_CONFLICT_RETRIES; attempt++) {
    if (!isCurrent()) return "failed";
    const outcome = await encryptAndUploadProfile({
      runtime,
      workspaceId: workspace.id,
      userId,
      keyVersion,
      baseRevision,
      displayName,
      avatar,
      isCurrent,
    });
    if (outcome.ok) {
      if (!isCurrent()) return "failed";
      await store.meta.put({
        key: `${SYNC_RECORD_PREFIX}${workspace.id}`,
        value: { keyVersion, revision: outcome.revision, profileDigest },
      });
      return "synced";
    }
    if (outcome.retryRevision === undefined) return "failed";
    baseRevision = outcome.retryRevision;
  }
  return "failed";
}

function activeProfileSyncContext(runtime: VaultRuntime) {
  const state = useVault.getState();
  const store = runtime.store;
  if (
    state.phase !== "open" ||
    !store ||
    !state.bundle ||
    !state.session?.approved ||
    state.session.userId !== state.bundle.id
  ) {
    return;
  }
  const guard = makeVaultGuard(runtime, store, state.bundle.id);
  return {
    store,
    bundle: state.bundle,
    targets: eligibleSharedWorkspaces(runtime, state.workspaces),
    isCurrent: () => isActiveApprovedCloudVault(guard),
  };
}

let inFlightProfileSync: Promise<ProfileSyncStatus> | null = null;
let rerunProfileSync = false;

export function syncWorkspaceProfiles(runtime: VaultRuntime): Promise<ProfileSyncStatus> {
  if (inFlightProfileSync) {
    rerunProfileSync = true;
    return inFlightProfileSync.then(() => {
      if (!rerunProfileSync) return inFlightProfileSync ?? runSyncWorkspaceProfiles(runtime);
      rerunProfileSync = false;
      return syncWorkspaceProfiles(runtime);
    });
  }
  const run = runSyncWorkspaceProfiles(runtime).finally(() => {
    if (inFlightProfileSync === run) inFlightProfileSync = null;
  });
  inFlightProfileSync = run;
  return run;
}

async function syncAllTargets(params: {
  runtime: VaultRuntime;
  store: LocalStore;
  userId: string;
  targets: Workspace[];
  displayName: string | undefined;
  avatar: AvatarInput;
  profileDigest: string;
  isCurrent: () => boolean;
}): Promise<ProfileSyncStatus> {
  const { runtime, store, userId, targets, displayName, avatar, profileDigest, isCurrent } = params;
  let syncedCount = 0;
  let failedCount = 0;
  for (const workspace of targets) {
    if (!isCurrent()) return IDLE_STATUS;
    const outcome = await syncSingleWorkspaceProfile({
      runtime,
      store,
      workspace,
      userId,
      displayName,
      avatar,
      profileDigest,
      isCurrent,
    });
    if (outcome === "failed") failedCount++;
    else syncedCount++;
  }
  const result: ProfileSyncStatus = {
    state: failedCount === 0 ? "synced" : navigator.onLine ? "partial" : "offline",
    syncedCount,
    totalCount: targets.length,
    failedCount,
  };
  if (isCurrent()) useVault.setState({ profileSyncStatus: result });
  return result;
}

async function runSyncWorkspaceProfiles(runtime: VaultRuntime): Promise<ProfileSyncStatus> {
  const context = activeProfileSyncContext(runtime);
  if (!context) return IDLE_STATUS;
  const { store, bundle, targets, isCurrent } = context;
  if (targets.length === 0) {
    if (isCurrent()) useVault.setState({ profileSyncStatus: IDLE_STATUS });
    return IDLE_STATUS;
  }
  if (!navigator.onLine) {
    const offline: ProfileSyncStatus = {
      state: "offline",
      syncedCount: 0,
      totalCount: targets.length,
      failedCount: targets.length,
    };
    if (isCurrent()) useVault.setState({ profileSyncStatus: offline });
    return offline;
  }
  const avatar = await readPersonalAvatarBytes(store, bundle, runtime.keys);
  try {
    if (!isCurrent()) return IDLE_STATUS;
    const displayName = useVault.getState().accountDisplayName;
    const profileDigest = await computeProfileDigest(displayName, avatar);
    useVault.setState({
      profileSyncStatus: {
        state: "syncing",
        syncedCount: 0,
        totalCount: targets.length,
        failedCount: 0,
      },
    });
    return await syncAllTargets({
      runtime,
      store,
      userId: bundle.id,
      targets,
      displayName,
      avatar,
      profileDigest,
      isCurrent,
    });
  } finally {
    avatar?.bytes.fill(0);
  }
}

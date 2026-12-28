import { validateDecryptedAvatarBytes } from "@/application/account/avatar-image.client";
import { type VaultRuntime } from "@/application/vault-state.client";
import { api } from "@veylo/api-client";
import {
  decryptWorkspaceMemberAvatar,
  decryptWorkspaceMemberProfile,
  type Unlocked,
} from "@veylo/crypto";
import {
  DEFAULT_MEMBER_DISPLAY_NAME,
  type AvatarMimeType,
  type Workspace,
  type WorkspaceMember,
  type WorkspaceMemberProfile,
} from "@veylo/shared";

export interface DecryptedMemberProfile {
  displayName?: string;
  avatarId?: string;
  avatarMime?: AvatarMimeType;
  revision?: number;
  keyVersion?: number;
}

export async function decryptMemberProfileEntry(
  keys: Unlocked,
  workspace: Pick<Workspace, "id" | "keyVersion">,
  userId: string,
  profile: WorkspaceMemberProfile | null | undefined,
): Promise<DecryptedMemberProfile> {
  if (!profile) return {};
  const expectedKeyVersion = workspace.keyVersion ?? 1;
  if (profile.keyVersion !== expectedKeyVersion) return {};
  try {
    const payload = await decryptWorkspaceMemberProfile(
      keys,
      {
        workspaceId: workspace.id,
        userId,
        keyVersion: profile.keyVersion,
        revision: profile.revision,
        ciphertext: profile.ciphertext,
      },
      expectedKeyVersion,
    );
    return {
      displayName: payload.displayName,
      avatarId:
        payload.avatarId && profile.avatarId === payload.avatarId ? payload.avatarId : undefined,
      avatarMime:
        payload.avatarId && profile.avatarId === payload.avatarId ? payload.avatarMime : undefined,
      revision: profile.revision,
      keyVersion: profile.keyVersion,
    };
  } catch {
    return {};
  }
}

export async function decryptWorkspaceMembersProfiles(
  keys: Unlocked,
  workspace: Pick<Workspace, "id" | "ownerId" | "keyVersion" | "ownerProfile">,
  members: WorkspaceMember[],
): Promise<Map<string, DecryptedMemberProfile>> {
  const result = new Map<string, DecryptedMemberProfile>();
  result.set(
    workspace.ownerId,
    await decryptMemberProfileEntry(keys, workspace, workspace.ownerId, workspace.ownerProfile),
  );
  for (const member of members) {
    result.set(
      member.userId,
      await decryptMemberProfileEntry(keys, workspace, member.userId, member.profile),
    );
  }
  return result;
}

export async function loadWorkspaceMemberAvatarUrl(params: {
  runtime: VaultRuntime;
  workspace: Pick<Workspace, "id" | "keyVersion">;
  userId: string;
  profile: DecryptedMemberProfile;
  signal?: AbortSignal;
}): Promise<string | undefined> {
  const { runtime, workspace, userId, profile, signal } = params;
  if (!profile.avatarId || !profile.revision || !profile.keyVersion) return undefined;
  const expectedKeyVersion = workspace.keyVersion ?? 1;
  if (profile.keyVersion !== expectedKeyVersion) return undefined;
  const epoch = runtime.generation;
  const asset = await api.v1.workspaces.members.avatar(
    workspace.id,
    userId,
    profile.avatarId,
    signal,
  );
  if (runtime.generation !== epoch || signal?.aborted) return undefined;
  const bytes = await decryptWorkspaceMemberAvatar(
    runtime.keys,
    {
      workspaceId: workspace.id,
      userId,
      expectedKeyVersion,
      revision: profile.revision,
      expectedAvatarId: profile.avatarId,
    },
    asset,
  );
  try {
    if (runtime.generation !== epoch || signal?.aborted) return undefined;
    const mimeType = validateDecryptedAvatarBytes(bytes);
    const url = URL.createObjectURL(new Blob([bytes], { type: mimeType }));
    runtime.attachmentUrls.add(url);
    return url;
  } finally {
    bytes.fill(0);
  }
}

export function memberDisplayLabel(displayName: string | undefined): string {
  return displayName?.trim() ? displayName : DEFAULT_MEMBER_DISPLAY_NAME;
}

function normalizeSearchTerm(value: string): string {
  return value.normalize("NFKC").trim().toLowerCase();
}

export function matchesMemberSearch(
  entry: { displayName?: string; roleLabel: string },
  query: string,
): boolean {
  const normalized = normalizeSearchTerm(query);
  if (!normalized) return true;
  const name = normalizeSearchTerm(memberDisplayLabel(entry.displayName));
  const role = normalizeSearchTerm(entry.roleLabel);
  return name.includes(normalized) || role.includes(normalized);
}

export function hasDuplicateDisplayNames(names: (string | undefined)[]): boolean {
  const seen = new Set<string>();
  for (const name of names) {
    const trimmed = name?.trim();
    if (!trimmed) continue;
    const key = trimmed.normalize("NFKC").toLowerCase();
    if (seen.has(key)) return true;
    seen.add(key);
  }
  return false;
}

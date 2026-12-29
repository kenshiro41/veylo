import { isValidPageId, PAGE_MENTION_TYPE } from "@/application/pages/page-links-model";
import { type VaultState } from "@/application/vault-state.client";
import { type Session, type Workspace, type WorkspaceRole } from "@veylo/shared";

export type MentionMember = {
  userId: string;
  displayName: string;
  role: WorkspaceRole | "owner";
  avatarUrl?: string;
};

export type MentionDirectory = {
  workspace: Workspace;
  session: Session;
  members: ReadonlyMap<string, MentionMember>;
};

export function mentionWorkspace(state: VaultState) {
  const { session, bundle, accountId } = state;
  if (
    state.phase !== "open" ||
    !session?.approved ||
    session.userId !== accountId ||
    bundle?.id !== accountId ||
    state.pendingKeys ||
    state.pendingLogout ||
    state.deviceRevoked
  ) {
    return;
  }
  const workspace = state.workspaces.find((w) => w.id === state.workspaceId);
  if (
    !workspace ||
    (!workspace.access && !workspace.grantRequired) ||
    workspace.revoked ||
    workspace.keyPending ||
    workspace.rotationPending ||
    (workspace.ownerId !== accountId && !workspace.membershipId)
  ) {
    return;
  }
  return workspace;
}

export function currentDirectory(state: VaultState) {
  const directory = state.mentionDirectory;
  if (
    directory &&
    directory.session === state.session &&
    directory.workspace === mentionWorkspace(state)
  ) {
    return directory;
  }
}

// Keep the existing atom and its exact props so older Yjs clients preserve the reference.
// The tagged target cannot be a valid page UUID, so they render only the neutral fallback.
const prefix = "member:";
export const MEMBER_FALLBACK = "@メンバー";

export function memberMention(workspaceId: string, userId: string) {
  return {
    type: PAGE_MENTION_TYPE,
    props: { pageId: `${prefix}${workspaceId}:${userId}`, fallbackTitle: MEMBER_FALLBACK },
  };
}

export function isMemberTarget(target: unknown): target is string {
  return typeof target === "string" && target.startsWith(prefix);
}

export function memberLabel(state: VaultState, target: string) {
  const directory = currentDirectory(state);
  const parts = target.split(":", 4);
  const [, workspaceId, userId] = parts;
  if (
    !directory ||
    parts.length !== 3 ||
    directory.workspace.id !== workspaceId ||
    !isValidPageId(userId)
  ) {
    return MEMBER_FALLBACK;
  }
  const member = directory.members.get(userId);
  return member ? `@${member.displayName}` : MEMBER_FALLBACK;
}

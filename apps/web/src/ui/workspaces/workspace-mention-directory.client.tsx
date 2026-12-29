import { useQuery } from "@tanstack/react-query";
import { useLayoutEffect } from "react";
import { mentionWorkspace, type MentionMember } from "@/application/pages/member-mention.client";
import { useVault } from "@/application/vault.client";
import { useOnlineStatus } from "@/ui/hooks/use-online-status";
import { queryKeys } from "@/ui/query-client";
import { api } from "@veylo/api-client";
import { type Workspace, type Session, type WorkspaceMember } from "@veylo/shared";
import { useMemberProfiles } from "./use-member-profiles.client";

type Scope = { workspace: Workspace; session: Session };

function DirectoryProfiles({
  workspace,
  session,
  members,
}: Scope & { members: WorkspaceMember[] }) {
  const { profiles, avatarUrls } = useMemberProfiles(workspace, members, true);
  // The roster can predate publication of our own profile, especially just after joining.
  const ownName = useVault((state) =>
    state.profileSyncStatus?.state === "synced" ? state.accountDisplayName : undefined,
  );
  useLayoutEffect(() => {
    if (!profiles.size) return;
    const entries = new Map<string, MentionMember>();
    const add = (userId: string, role: MentionMember["role"]) => {
      const displayName =
        userId === session.userId && ownName ? ownName : profiles.get(userId)?.displayName;
      if (displayName) {
        entries.set(userId, { userId, role, displayName, avatarUrl: avatarUrls.get(userId) });
      }
    };
    add(workspace.ownerId, "owner");
    for (const member of members) add(member.userId, member.role);
    const mentionDirectory = { workspace, session, members: entries };
    useVault.setState({ mentionDirectory });
    return () => {
      if (useVault.getState().mentionDirectory === mentionDirectory) {
        useVault.setState({ mentionDirectory: undefined });
      }
    };
  }, [workspace, session, members, profiles, avatarUrls, ownName]);
  return null;
}

function AuthorizedDirectory({ workspace, session }: Scope) {
  const query = useQuery({
    queryKey: queryKeys.workspaceMembers(session.userId, session.deviceId, workspace.id),
    queryFn: ({ signal }) => api.v1.workspaces.members.list(workspace.id, signal),
    refetchOnWindowFocus: true,
    refetchOnMount: "always",
  });
  const members = query.data;
  if (
    !query.isSuccess ||
    query.isFetching ||
    !members?.length ||
    (workspace.ownerId !== session.userId && !members.some((m) => m.userId === session.userId))
  ) {
    return null;
  }
  return (
    <DirectoryProfiles
      key={query.dataUpdatedAt}
      workspace={workspace}
      session={session}
      members={members}
    />
  );
}

// Fetch independently of document contents, opening the menu, typing or selecting a result.
export function WorkspaceMentionDirectory() {
  const workspace = useVault(mentionWorkspace);
  const session = useVault((state) => state.session);
  const online = useOnlineStatus();
  if (!workspace || !session || !online) return null;
  return (
    <AuthorizedDirectory
      key={[
        session.userId,
        session.deviceId,
        workspace.id,
        workspace.membershipId,
        workspace.keyVersion,
      ].join(":")}
      workspace={workspace}
      session={session}
    />
  );
}

import { useEffect, useState } from "react";
import {
  decryptWorkspaceMembers,
  loadWorkspaceMemberAvatar,
  releaseAttachmentUrl,
} from "@/application/vault.client";
import { type DecryptedMemberProfile } from "@/application/workspaces/workspace-member-profiles.client";
import { type Workspace, type WorkspaceMember } from "@veylo/shared";
async function loadAvatarEntries(
  workspace: Workspace,
  profiles: Map<string, DecryptedMemberProfile>,
  signal: AbortSignal,
  created: string[],
): Promise<Map<string, string>> {
  const next = new Map<string, string>();
  for (const [memberUserId, profile] of profiles) {
    if (!profile.avatarId) continue;
    try {
      const url = await loadWorkspaceMemberAvatar(workspace, memberUserId, profile, signal);
      if (!url) continue;
      if (signal.aborted) {
        releaseAttachmentUrl(url);
        return next;
      }
      created.push(url);
      next.set(memberUserId, url);
    } catch {
      // Unreadable or unavailable avatars fall back to the local initial avatar.
    }
  }
  return next;
}

const emptyProfiles = new Map<string, DecryptedMemberProfile>();
const emptyUrls = new Map<string, string>();

export function useMemberProfiles(
  workspace: Workspace,
  members: WorkspaceMember[],
  connected: boolean,
) {
  const [loaded, setLoaded] = useState<{
    workspace: Workspace;
    members: WorkspaceMember[];
    profiles: Map<string, DecryptedMemberProfile>;
  }>();
  const [avatars, setAvatars] = useState<{
    profiles: Map<string, DecryptedMemberProfile>;
    urls: Map<string, string>;
  }>();
  const profiles =
    connected && loaded?.workspace === workspace && loaded.members === members
      ? loaded.profiles
      : emptyProfiles;

  useEffect(() => {
    if (!connected) return;
    let active = true;
    decryptWorkspaceMembers(workspace, members)
      .then((resolved) => {
        if (active) setLoaded({ workspace, members, profiles: resolved });
        return resolved;
      })
      .catch(() => {
        if (active) setLoaded(undefined);
      });
    return () => {
      active = false;
    };
  }, [connected, members, workspace]);

  useEffect(() => {
    if (!profiles.size) return;
    const controller = new AbortController();
    const created: string[] = [];
    loadAvatarEntries(workspace, profiles, controller.signal, created)
      .then((next) => {
        if (!controller.signal.aborted) {
          setAvatars({ profiles, urls: next });
        }
        return next;
      })
      .catch(() => {});
    return () => {
      controller.abort();
      for (const url of created) releaseAttachmentUrl(url);
    };
  }, [profiles, workspace]);

  return {
    profiles,
    avatarUrls: avatars?.profiles === profiles ? avatars.urls : emptyUrls,
  };
}

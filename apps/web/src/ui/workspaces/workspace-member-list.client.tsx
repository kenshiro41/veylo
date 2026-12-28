import { type ChangeEvent, useEffect, useState } from "react";
import {
  decryptWorkspaceMembers,
  loadWorkspaceMemberAvatar,
  releaseAttachmentUrl,
} from "@/application/vault.client";
import {
  type DecryptedMemberProfile,
  matchesMemberSearch,
} from "@/application/workspaces/workspace-member-profiles.client";
import { Field } from "@/ui/primitives/field.client";
import { MemberAvatar } from "@/ui/primitives/member-avatar.client";
import { Notice } from "@/ui/primitives/notice.client";
import { type Workspace, type WorkspaceMember } from "@veylo/shared";
import { WorkspaceRoleOptions, roleLabels } from "./workspace-role-options.client";
import styles from "./workspace.module.css";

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

export function useMemberProfiles(
  workspace: Workspace,
  members: WorkspaceMember[],
  connected: boolean,
) {
  const [profiles, setProfiles] = useState<Map<string, DecryptedMemberProfile>>(() => new Map());
  const [avatarUrls, setAvatarUrls] = useState<Map<string, string>>(() => new Map());

  useEffect(() => {
    if (!connected) return;
    let active = true;
    decryptWorkspaceMembers(workspace, members)
      .then((resolved) => {
        if (active) setProfiles(resolved);
        return resolved;
      })
      .catch(() => {
        if (active) {
          setProfiles((current) =>
            current.size === 0 ? current : new Map<string, DecryptedMemberProfile>(),
          );
        }
      });
    return () => {
      active = false;
    };
  }, [connected, members, workspace]);

  useEffect(() => {
    if (!connected) return;
    const controller = new AbortController();
    const created: string[] = [];
    loadAvatarEntries(workspace, profiles, controller.signal, created)
      .then((next) => {
        if (!controller.signal.aborted) {
          setAvatarUrls((current) => (current.size === 0 && next.size === 0 ? current : next));
        }
        return next;
      })
      .catch(() => {});
    return () => {
      controller.abort();
      for (const url of created) releaseAttachmentUrl(url);
    };
  }, [connected, profiles, workspace]);

  return {
    profiles: connected ? profiles : new Map<string, DecryptedMemberProfile>(),
    avatarUrls: connected ? avatarUrls : new Map<string, string>(),
  };
}

export interface MemberRowView {
  id?: string;
  userId: string;
  role: WorkspaceMember["role"];
  displayName?: string;
  label: string;
  avatarUrl?: string;
  selected: boolean;
  toggleSelected: () => void;
  changeRole: (event: ChangeEvent<HTMLSelectElement>) => void;
}

function MemberRowItem({
  member,
  userId,
  owner,
  connected,
  busy,
  grantRequired,
  reviewKeys,
}: {
  member: MemberRowView;
  userId?: string;
  owner: boolean;
  connected: boolean;
  busy: boolean;
  grantRequired?: boolean;
  reviewKeys: boolean;
}) {
  if (!owner) {
    return (
      <li className={styles.memberRow}>
        <span className={styles.memberIdentity}>
          <MemberAvatar
            seed={member.userId}
            displayName={member.displayName}
            avatarUrl={member.avatarUrl}
          />
          <span>
            {member.label}
            {member.userId === userId && "（自分）"}
          </span>
        </span>
        <span className={styles.memberMeta}>· {roleLabels[member.role]}</span>
      </li>
    );
  }
  return (
    <li className={styles.memberRow}>
      {reviewKeys && member.id && (
        <label>
          <input
            type="checkbox"
            checked={member.selected}
            onChange={member.toggleSelected}
            disabled={busy}
          />
          <span>{member.label} を選択</span>
        </label>
      )}
      <MemberAvatar
        seed={member.userId}
        displayName={member.displayName}
        avatarUrl={member.avatarUrl}
      />
      <Field label={`${member.label} の権限`}>
        <select
          value={member.role}
          onChange={member.changeRole}
          disabled={!member.id || !connected || busy || (grantRequired && !reviewKeys)}
        >
          <WorkspaceRoleOptions />
        </select>
      </Field>
    </li>
  );
}

function OwnerRowItem({
  ownerId,
  owner,
  ownerDisplay,
}: {
  ownerId: string;
  owner: boolean;
  ownerDisplay: { displayName?: string; label: string; avatarUrl?: string };
}) {
  return (
    <li className={styles.memberRow}>
      <span className={styles.memberIdentity}>
        <MemberAvatar
          seed={ownerId}
          displayName={ownerDisplay.displayName}
          avatarUrl={ownerDisplay.avatarUrl}
        />
        <span>
          {ownerDisplay.label}
          {owner && "（自分）"}
        </span>
      </span>
      <span className={styles.memberMeta}>· 所有者</span>
    </li>
  );
}

export function WorkspaceMemberList({
  workspace,
  owner,
  connected,
  busy,
  userId,
  ownerDisplay,
  rows,
  searchQuery,
  onSearchChange,
  hasDuplicates,
  isError,
  isPending,
  reviewKeys,
}: {
  workspace: Workspace;
  owner: boolean;
  connected: boolean;
  busy: boolean;
  userId?: string;
  ownerDisplay: { displayName?: string; label: string; avatarUrl?: string };
  rows: MemberRowView[];
  searchQuery: string;
  onSearchChange: (event: ChangeEvent<HTMLInputElement>) => void;
  hasDuplicates: boolean;
  isError: boolean;
  isPending: boolean;
  reviewKeys: boolean;
}) {
  if (!connected) return <Notice>接続するとメンバー一覧を取得できます。</Notice>;
  if (isError) return <Notice variant="error">メンバー一覧を取得できませんでした。</Notice>;
  if (isPending) return <output>メンバー一覧を取得しています…</output>;
  const showOwner = matchesMemberSearch(
    { displayName: ownerDisplay.displayName, roleLabel: "所有者" },
    searchQuery,
  );
  const visibleRows = rows.filter((member) =>
    matchesMemberSearch(
      { displayName: member.displayName, roleLabel: roleLabels[member.role] },
      searchQuery,
    ),
  );
  return (
    <>
      {rows.length > 0 && (
        <Field label="メンバーを検索">
          <input
            type="search"
            value={searchQuery}
            onChange={onSearchChange}
            placeholder="表示名・役割で絞り込み"
            autoComplete="off"
          />
        </Field>
      )}
      {hasDuplicates && (
        <Notice>
          同じ表示名のメンバーがいます。役割やアバターで区別できます。必要に応じてアカウント設定から表示名やアバターを変更できます。
        </Notice>
      )}
      <ul className={styles.managementList}>
        {showOwner && (
          <OwnerRowItem ownerId={workspace.ownerId} owner={owner} ownerDisplay={ownerDisplay} />
        )}
        {visibleRows.map((member) => (
          <MemberRowItem
            key={member.userId}
            member={member}
            userId={userId}
            owner={owner}
            connected={connected}
            busy={busy}
            grantRequired={workspace.grantRequired}
            reviewKeys={reviewKeys}
          />
        ))}
      </ul>
    </>
  );
}

import { type ChangeEvent } from "react";
import { matchesMemberSearch } from "@/application/workspaces/workspace-member-profiles.client";
import { Field } from "@/ui/primitives/field.client";
import { MemberAvatar } from "@/ui/primitives/member-avatar.client";
import { Notice } from "@/ui/primitives/notice.client";
import { type Workspace, type WorkspaceMember } from "@veylo/shared";
import { WorkspaceRoleOptions, roleLabels } from "./workspace-role-options.client";
import styles from "./workspace.module.css";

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

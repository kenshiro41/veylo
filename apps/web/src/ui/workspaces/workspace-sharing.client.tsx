import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type ChangeEvent, type ComponentProps, useRef, useState } from "react";
import * as v from "valibot";
import {
  useVault,
  inviteToWorkspace,
  stopSharing,
  previewWorkspaceRosterChange,
  rotateWorkspaceKeys,
} from "@/application/vault.client";
import {
  invitationHashPrefix,
  parseWorkspaceInvitation,
} from "@/application/workspaces/workspace-invitation.client";
import type { useAsyncAction } from "@/ui/hooks/use-async-action";
import { Button } from "@/ui/primitives/button.client";
import { Field } from "@/ui/primitives/field.client";
import { Notice } from "@/ui/primitives/notice.client";
import { SectionHeading } from "@/ui/primitives/section-heading.client";
import { queryKeys } from "@/ui/query-client";
import { api } from "@veylo/api-client";
import {
  type Workspace,
  type WorkspaceMember,
  type WorkspaceRole,
  workspaceRoleSchema,
} from "@veylo/shared";
import {
  LegacyWorkspaceStopSharing,
  RosterSummary,
  WorkspaceDeviceVerification,
  WorkspaceKeyRotation,
} from "./workspace-key-settings.client";
import styles from "./workspace.module.css";
import surface from "@/ui/primitives/surface.module.css";

type WorkspaceSharingProps = {
  workspace: Workspace;
  owner: boolean;
  connected: boolean;
} & Pick<ReturnType<typeof useAsyncAction>, "busy" | "perform">;

const roleLabels: Record<WorkspaceRole, string> = { viewer: "閲覧のみ", editor: "編集可" };

function useWorkspaceMembers({ workspace, connected, perform }: WorkspaceSharingProps) {
  const userId = useVault((state) => state.session?.userId);
  const deviceId = useVault((state) => state.session?.deviceId);
  const queryClient = useQueryClient();
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [rolePreview, setRolePreview] =
    useState<Awaited<ReturnType<typeof previewWorkspaceRosterChange>>>();
  const queryKey = queryKeys.workspaceMembers(userId, deviceId, workspace.id);
  const membersQuery = useQuery({
    queryKey: connected ? queryKey : queryKeys.disabledWorkspaceMembers(workspace.id),
    queryFn: ({ signal }) => api.v1.workspaces.members.list(workspace.id, signal),
    enabled: connected,
  });
  const updateRoleMutation = useMutation({
    mutationFn: ({ memberId, role }: { memberId: string; role: WorkspaceRole }) =>
      api.v1.workspaces.members.update(workspace.id, memberId, { role }),
    onSuccess: (_data, { memberId, role }) => {
      queryClient.setQueryData<WorkspaceMember[]>(queryKey, (list) =>
        list?.map((row) => (row.id === memberId ? { ...row, role } : row)),
      );
    },
  });
  const reload = () =>
    perform(async () => {
      await membersQuery.refetch({ throwOnError: true });
    });
  const changeRole = (memberId: string, event: ChangeEvent<HTMLSelectElement>) => {
    const role = v.parse(workspaceRoleSchema, event.target.value);
    if (workspace.grantRequired) {
      if (!import.meta.env.DEV) return;
      return perform(
        () => previewWorkspaceRosterChange(workspace.id, { membershipId: memberId, role }),
        "",
        setRolePreview,
      );
    }
    return perform(
      () => updateRoleMutation.mutateAsync({ memberId, role }),
      "メンバーの権限を変更しました",
    );
  };
  const clearMembers = () => queryClient.setQueryData<WorkspaceMember[]>(queryKey, []);
  const refresh = () => membersQuery.refetch({ throwOnError: true });
  const rows = (connected ? (membersQuery.data ?? []) : []).map((member) => ({
    ...member,
    selected: member.id ? selectedIds.includes(member.id) : false,
    toggleSelected: () => {
      const id = member.id;
      if (!id) return;
      setSelectedIds((current) =>
        current.includes(id) ? current.filter((item) => item !== id) : [...current, id],
      );
    },
    changeRole: (event: ChangeEvent<HTMLSelectElement>) =>
      member.id && changeRole(member.id, event),
  }));
  const revoke = () => perform(stopSharing, "共有を停止して鍵を更新しました", clearMembers);
  const cancelRoleChange = () => setRolePreview(undefined);
  const applyRoleChange = () =>
    perform(
      async () => {
        if (!rolePreview) throw new Error("権限変更を確認してください");
        await rotateWorkspaceKeys(workspace.id, rolePreview.approval);
        await refresh();
      },
      "メンバーの権限を変更しました",
      cancelRoleChange,
    );
  return {
    userId,
    rows,
    reload,
    refresh,
    revoke,
    membersQuery,
    rolePreview,
    cancelRoleChange,
    applyRoleChange,
  };
}

function RoleOptions() {
  return (
    <>
      <option value="viewer">{roleLabels.viewer}</option>
      <option value="editor">{roleLabels.editor}</option>
    </>
  );
}

type MembersModel = ReturnType<typeof useWorkspaceMembers>;

function WorkspaceMemberList({
  workspace,
  owner,
  connected,
  busy,
  model,
  reviewKeys,
}: WorkspaceSharingProps & { model: MembersModel; reviewKeys: boolean }) {
  const { userId, rows, membersQuery } = model;
  if (!connected) return <Notice>接続するとメンバー一覧を取得できます。</Notice>;
  if (membersQuery.isError) {
    return <Notice variant="error">メンバー一覧を取得できませんでした。</Notice>;
  }
  if (membersQuery.isPending) return <output>メンバー一覧を取得しています…</output>;
  return (
    <ul className={styles.managementList}>
      <li>
        アカウント {workspace.ownerId} · 所有者{owner && "（自分）"}
      </li>
      {rows.map((member) => (
        <li key={member.userId}>
          {owner ? (
            <>
              {reviewKeys && member.id && (
                <label>
                  <input
                    type="checkbox"
                    checked={member.selected}
                    onChange={member.toggleSelected}
                    disabled={busy}
                  />
                  <span>アカウント {member.userId} を選択</span>
                </label>
              )}
              <Field label={`アカウント ${member.userId}`}>
                <select
                  value={member.role}
                  onChange={member.changeRole}
                  disabled={
                    !member.id || !connected || busy || (workspace.grantRequired && !reviewKeys)
                  }
                >
                  <RoleOptions />
                </select>
              </Field>
            </>
          ) : (
            <>
              アカウント {member.userId}
              {member.userId === userId && "（自分）"} · {roleLabels[member.role]}
            </>
          )}
        </li>
      ))}
    </ul>
  );
}

export function WorkspaceSharing(props: WorkspaceSharingProps) {
  const { workspace, owner, connected, busy, perform } = props;
  const model = useWorkspaceMembers(props);
  const { reload, rows, membersQuery } = model;
  const reviewKeys = import.meta.env.DEV;
  return (
    <>
      {workspace.rotationPending && (
        <WorkspaceRotationNotice owner={owner} role={workspace.role} reviewKeys={reviewKeys} />
      )}
      {workspace.keyPending && (
        <Notice>共有鍵を受け取るには所有者の端末を照合してください。</Notice>
      )}
      <SectionHeading>メンバー</SectionHeading>
      <WorkspaceMemberList {...props} model={model} reviewKeys={reviewKeys} />
      {owner && reviewKeys && connected && model.rolePreview && (
        <WorkspaceRoleConfirmation model={model} busy={busy} />
      )}
      <Button
        label="メンバー一覧を更新"
        disabled={!connected || busy || membersQuery.isFetching}
        onClick={reload}
      />
      {reviewKeys && connected && (
        <WorkspaceDeviceVerification
          workspace={workspace}
          owner={owner}
          members={rows}
          busy={busy}
          perform={perform}
        />
      )}
      {owner && <OwnerWorkspaceSharing {...props} model={model} reviewKeys={reviewKeys} />}
    </>
  );
}

function WorkspaceRoleConfirmation({ model, busy }: { model: MembersModel; busy: boolean }) {
  const { rolePreview, applyRoleChange, cancelRoleChange } = model;
  if (!rolePreview) return null;
  return (
    <section aria-label="権限変更の確認">
      <RosterSummary label="変更前" roster={rolePreview.previous} />
      <RosterSummary label="変更後" roster={rolePreview.approval.roster} />
      <Notice>表示されたアカウント、権限、端末の変更を本人と確認してください。</Notice>
      <Button label="パスキーで権限変更を承認して鍵を更新" busy={busy} onClick={applyRoleChange} />
      <Button label="キャンセル" disabled={busy} onClick={cancelRoleChange} />
    </section>
  );
}

function OwnerWorkspaceSharing({
  workspace,
  connected,
  busy,
  perform,
  model,
  reviewKeys,
}: WorkspaceSharingProps & { model: MembersModel; reviewKeys: boolean }) {
  const { rows, refresh, revoke } = model;
  const selected = rows.filter((member) => member.selected);
  return (
    <>
      {!workspace.rotationPending && !workspace.grantRequired && (
        <WorkspaceInvitations
          key={workspace.keyVersion ?? 1}
          workspaceId={workspace.id}
          connected={connected}
          busy={busy}
          perform={perform}
        />
      )}
      {reviewKeys && workspace.access && (
        <WorkspaceKeyRotation
          workspaceId={workspace.id}
          selected={selected}
          connected={connected}
          busy={busy}
          perform={perform}
          reload={refresh}
          allowStop={Boolean(workspace.grantRequired)}
          rotationPending={workspace.rotationPending}
        />
      )}
      {!workspace.grantRequired && (
        <LegacyWorkspaceStopSharing busy={busy} connected={connected} revoke={revoke} />
      )}
    </>
  );
}

function WorkspaceRotationNotice({
  owner,
  role,
  reviewKeys,
}: {
  owner: boolean;
  role?: WorkspaceRole;
  reviewKeys: boolean;
}) {
  return (
    <Notice>
      メンバーが脱退したため、共有鍵の更新までクラウドへの書き込みを停止しています。
      {role !== "viewer" && "新しい編集はこの端末に保存されます。"}
      {owner
        ? reviewKeys
          ? "共有鍵を更新すると再開できます。"
          : "下の「全員への共有を停止して鍵を更新」で再開できます。"
        : "所有者が鍵を更新するまでお待ちください。"}
    </Notice>
  );
}

type InvitationProps = Pick<WorkspaceSharingProps, "connected" | "busy" | "perform"> & {
  workspaceId: string;
};

function useWorkspaceInvitations({ workspaceId, perform }: InvitationProps) {
  const userId = useVault((state) => state.session?.userId);
  const deviceId = useVault((state) => state.session?.deviceId);
  const queryClient = useQueryClient();
  const [showPending, setShowPending] = useState(false);
  const [invitation, setInvitation] = useState("");
  const [role, setRole] = useState<WorkspaceRole>("viewer");
  const queryKey = [...queryKeys.workspacesRoot, workspaceId, "invitations", userId, deviceId];
  const toggle = useRef<HTMLButtonElement>(null);
  const refresh = () => queryClient.invalidateQueries({ queryKey, exact: true });
  const changeRole: NonNullable<ComponentProps<"select">["onChange"]> = (event) => {
    setRole(v.parse(workspaceRoleSchema, event.target.value));
    setInvitation("");
  };
  const issue = () =>
    perform(
      async () => {
        const code = await inviteToWorkspace(role);
        await refresh();
        return code;
      },
      "招待リンクを発行しました",
      (code) => setInvitation(`${location.origin}/${invitationHashPrefix}${code}`),
    );
  const copy = () =>
    perform(() => navigator.clipboard.writeText(invitation), "招待リンクをコピーしました");
  const cancel = (id: string) =>
    perform(
      async () => {
        await api.v1.workspaces.invitations.cancel(workspaceId, id);
        queryClient.setQueryData<Awaited<ReturnType<typeof api.v1.workspaces.invitations.list>>>(
          queryKey,
          (items) => items?.filter((item) => item.id !== id),
        );
        await refresh();
      },
      "招待を取り消しました",
      () => {
        if (parseWorkspaceInvitation(invitation)?.id === id) setInvitation("");
        toggle.current?.focus();
      },
    );
  const togglePending = () => setShowPending(!showPending);
  return {
    role,
    changeRole,
    issue,
    invitation,
    copy,
    showPending,
    queryKey,
    toggle,
    togglePending,
    cancel,
  };
}

const invitationExpiry = new Intl.DateTimeFormat("ja-JP", {
  dateStyle: "medium",
  timeStyle: "short",
});

function WorkspaceInvitations(props: InvitationProps) {
  const { connected, busy } = props;
  const {
    issue,
    invitation,
    copy,
    role,
    changeRole,
    showPending,
    queryKey,
    toggle,
    togglePending,
    cancel,
  } = useWorkspaceInvitations(props);
  const show = showPending && connected;
  return (
    <>
      <SectionHeading>メンバーを招待</SectionHeading>
      <p>招待リンクは7日間有効で、1回だけ使えます。</p>
      <Field label="招待するメンバーの権限">
        <select value={role} onChange={changeRole} disabled={!connected || busy}>
          <RoleOptions />
        </select>
      </Field>
      <div className={surface.actionsCompact}>
        <Button label="招待リンクを発行" busy={busy} disabled={!connected} onClick={issue} />
        <Button
          ref={toggle}
          label="未使用の招待を管理"
          aria-expanded={show}
          disabled={!connected}
          onClick={togglePending}
        />
      </div>
      {invitation && connected && (
        <>
          <Field label="招待リンク">
            <textarea value={invitation} readOnly rows={3} spellCheck={false} />
          </Field>
          <Button label="招待リンクをコピー" onClick={copy} />
          <p className={surface.muted}>招待リンクは、参加してほしい相手だけに送ってください。</p>
        </>
      )}
      {show && <PendingWorkspaceInvitations {...props} queryKey={queryKey} cancel={cancel} />}
    </>
  );
}

type PendingInvitationProps = Pick<InvitationProps, "workspaceId" | "busy" | "perform"> & {
  queryKey: readonly (string | undefined)[];
  cancel: (id: string) => void;
};

function usePendingWorkspaceInvitations({
  workspaceId,
  queryKey,
  perform,
  cancel,
}: PendingInvitationProps) {
  const pending = useQuery({
    queryKey,
    queryFn: ({ signal }) => api.v1.workspaces.invitations.list(workspaceId, signal),
  });
  const retry = () => perform(() => pending.refetch());
  const rows = (pending.data ?? []).map((row) => ({ ...row, cancel: () => cancel(row.id) }));
  return { pending, retry, rows };
}

function PendingWorkspaceInvitations(props: PendingInvitationProps) {
  const { busy } = props;
  const { pending, retry, rows } = usePendingWorkspaceInvitations(props);
  if (pending.isError) {
    return <Button label="未使用の招待を再取得" busy={busy} onClick={retry} />;
  }
  if (pending.isPending) return <output>招待を取得しています…</output>;
  if (!rows.length) return <output>未使用の招待はありません。</output>;
  return (
    <>
      <p>招待を取り消すと新しい参加を拒否します。取得済みのデータや鍵は回収できません。</p>
      <ul className={styles.managementList} aria-label="未使用の招待">
        {rows.map(({ id, role, expiresAt, cancel }) => (
          <li key={id} className={styles.invitationRow}>
            <span>
              {roleLabels[role]} · 有効期限 {invitationExpiry.format(expiresAt)}
              <span className={surface.muted}> · {id}</span>
            </span>
            <Button
              label="取り消す"
              aria-label={`招待 ${id} を取り消す`}
              size="sm"
              busy={busy}
              onClick={cancel}
            />
          </li>
        ))}
      </ul>
    </>
  );
}

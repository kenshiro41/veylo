import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type ChangeEvent, useState } from "react";
import * as v from "valibot";
import {
  useVault,
  stopSharing,
  previewWorkspaceRosterChange,
  rotateWorkspaceKeys,
} from "@/application/vault.client";
import type { useAsyncAction } from "@/ui/hooks/use-async-action";
import { Button } from "@/ui/primitives/button.client";
import { Field } from "@/ui/primitives/field.client";
import { Notice } from "@/ui/primitives/notice.client";
import { SectionHeading } from "@/ui/primitives/section-heading.client";
import { queryKeys } from "@/ui/query-client";
import { api } from "@veylo/api-client";
import {
  PQ_REVIEW,
  type Workspace,
  type WorkspaceMember,
  type WorkspaceRole,
  workspaceRoleSchema,
} from "@veylo/shared";
import { WorkspaceAdmissionPanel } from "./workspace-admission.client";
import { WorkspaceInvitations } from "./workspace-invitations.client";
import {
  LegacyWorkspaceStopSharing,
  RosterSummary,
  WorkspaceDeviceVerification,
  WorkspaceKeyRotation,
} from "./workspace-key-settings.client";
import { WorkspaceOwnerReset } from "./workspace-owner-reset.client";
import { WorkspaceRoleOptions, roleLabels } from "./workspace-role-options.client";
import { WorkspaceRotationSubmit } from "./workspace-rotation-submit.client";
import styles from "./workspace.module.css";

type WorkspaceSharingProps = {
  workspace: Workspace;
  owner: boolean;
  connected: boolean;
} & Pick<ReturnType<typeof useAsyncAction>, "busy" | "perform">;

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
  const revoke = () => perform(() => stopSharing(), "共有を停止して鍵を更新しました", clearMembers);
  const cancelRoleChange = () => setRolePreview(undefined);
  const applyRoleChange = (recoveryKey?: string) =>
    perform(
      async () => {
        if (!rolePreview) throw new Error("権限変更を確認してください");
        await rotateWorkspaceKeys(workspace.id, rolePreview.approval, recoveryKey);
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
                  <WorkspaceRoleOptions />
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
      {reviewKeys && connected && workspace.grantRequired && (
        <WorkspaceOwnerReset
          key={JSON.stringify([workspace.id, workspace.keyVersion, workspace.keyPending])}
          {...props}
        />
      )}
      {reviewKeys && owner && connected && workspace.grantRequired && (
        <WorkspaceAdmissionPanel
          key={JSON.stringify([workspace.id, workspace.keyVersion])}
          rotationPending={workspace.rotationPending}
          workspaceId={workspace.id}
          refresh={model.refresh}
          busy={props.busy}
          perform={props.perform}
        />
      )}
      {owner && <OwnerWorkspaceSharing {...props} model={model} reviewKeys={reviewKeys} />}
    </>
  );
}

function WorkspaceRoleConfirmation({
  model,
  busy,
  enabled,
}: {
  model: MembersModel;
  busy: boolean;
  enabled: boolean;
}) {
  const { rolePreview, applyRoleChange, cancelRoleChange } = model;
  if (!enabled || !rolePreview?.previous) return null;
  return (
    <section aria-label="権限変更の確認">
      <RosterSummary label="変更前" roster={rolePreview.previous} />
      <RosterSummary label="変更後" roster={rolePreview.approval.roster} />
      <Notice>表示されたアカウント、権限、端末の変更を本人と確認してください。</Notice>
      <WorkspaceRotationSubmit
        label="パスキーで権限変更を承認して鍵を更新"
        busy={busy}
        submit={applyRoleChange}
      />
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
      <WorkspaceRoleConfirmation model={model} busy={busy} enabled={reviewKeys && connected} />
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
      {!workspace.grantRequired && !(PQ_REVIEW && workspace.rotationPending) && (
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
      共有鍵の更新までクラウドへの書き込みを停止しています。
      {role !== "viewer" && "新しい編集はこの端末に保存されます。"}
      {owner
        ? reviewKeys
          ? "脱退済みの参加資格や端末の変更を確認し、共有鍵を更新すると再開できます。"
          : "下の「全員への共有を停止して鍵を更新」で再開できます。"
        : "所有者が鍵を更新するまでお待ちください。"}
    </Notice>
  );
}

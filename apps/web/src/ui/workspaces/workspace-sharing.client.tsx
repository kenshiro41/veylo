import * as vb from "valibot";
import { Button } from "@astryxdesign/core/Button";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type ChangeEvent, type ComponentProps, useState } from "react";
import { useVault, inviteToWorkspace, stopSharing } from "@/application/vault.client";
import { invitationHashPrefix } from "@/application/workspaces/workspace-invitation.client";
import { Field } from "@/ui/components.client";
import type { useAsyncAction } from "@/ui/hooks/use-async-action";
import { queryKeys } from "@/ui/query-client";
import { api } from "@veylo/api-client";
import { type WorkspaceMember, type WorkspaceRole, workspaceRoleSchema } from "@veylo/shared";

function useWorkspaceSharingModel({
  workspaceId,
  connected,
  perform,
}: {
  workspaceId: string;
  connected: boolean;
  perform: ReturnType<typeof useAsyncAction>["perform"];
}) {
  const userId = useVault((state) => state.session?.userId);
  const deviceId = useVault((state) => state.session?.deviceId);
  const queryClient = useQueryClient();
  const [invitation, setInvitation] = useState("");
  const [role, setRole] = useState<WorkspaceRole>("viewer");
  const membersQueryKey = queryKeys.workspaceMembers(userId, deviceId, workspaceId);
  const membersQuery = useQuery({
    queryKey: connected ? membersQueryKey : queryKeys.disabledWorkspaceMembers(workspaceId),
    queryFn: ({ signal }) => api.v1.workspaces.members.list(workspaceId, signal),
    enabled: connected,
  });
  const updateRoleMutation = useMutation({
    mutationFn: ({ memberId, role: next }: { memberId: string; role: WorkspaceRole }) =>
      api.v1.workspaces.members.update(workspaceId, memberId, { role: next }),
    onSuccess: (_data, { memberId, role: next }) => {
      queryClient.setQueryData<WorkspaceMember[]>(membersQueryKey, (list) =>
        list?.map((row) => (row.id === memberId ? { ...row, role: next } : row)),
      );
    },
  });
  const members = connected ? (membersQuery.data ?? []) : [];
  const reload = () =>
    perform(async () => {
      await membersQuery.refetch();
    });
  const changeInviteRole: NonNullable<ComponentProps<"select">["onChange"]> = (event) => {
    setRole(vb.parse(workspaceRoleSchema, event.target.value));
    setInvitation("");
  };
  const rows = members.map((member) => {
    const changeRole = (event: ChangeEvent<HTMLSelectElement>) => {
      const next = vb.parse(workspaceRoleSchema, event.target.value);
      return perform(
        () => updateRoleMutation.mutateAsync({ memberId: member.id, role: next }),
        "メンバーの権限を変更しました",
      );
    };
    return { ...member, changeRole };
  });
  const issue = () =>
    perform(
      () => inviteToWorkspace(role),
      "招待リンクを発行しました",
      (code) => {
        setInvitation(`${location.origin}/${invitationHashPrefix}${code}`);
      },
    );
  const copy = () =>
    perform(() => navigator.clipboard.writeText(invitation), "招待リンクをコピーしました");
  const revoke = () =>
    perform(
      () => stopSharing(),
      "共有を停止して鍵を更新しました",
      () => {
        setInvitation("");
        queryClient.setQueryData<WorkspaceMember[]>(membersQueryKey, []);
      },
    );
  return {
    role,
    changeInviteRole,
    rows,
    reload,
    issue,
    invitation,
    copy,
    revoke,
  };
}
function RoleOptions() {
  return (
    <>
      <option value="viewer">閲覧のみ</option>
      <option value="editor">編集可</option>
    </>
  );
}
export function WorkspaceSharing({
  workspaceId,
  connected,
  busy,
  perform,
}: {
  workspaceId: string;
  connected: boolean;
  busy: boolean;
  perform: ReturnType<typeof useAsyncAction>["perform"];
}) {
  const { issue, invitation, copy, revoke, role, changeInviteRole, rows, reload } =
    useWorkspaceSharingModel({
      workspaceId,
      connected,
      perform,
    });
  return (
    <>
      <h3 className="settings-heading">メンバーを招待</h3>
      <p>招待リンクは7日間有効で、1回だけ使えます。</p>
      <Field label="招待するメンバーの権限">
        <select value={role} onChange={changeInviteRole} disabled={!connected || busy}>
          <RoleOptions />
        </select>
      </Field>
      <Button label="招待リンクを発行" isLoading={busy} isDisabled={!connected} onClick={issue} />
      {invitation && (
        <>
          <Field label="招待リンク">
            <textarea value={invitation} readOnly rows={3} spellCheck={false} />
          </Field>
          <Button label="招待リンクをコピー" onClick={copy} />
          <p className="muted">招待リンクは、参加してほしい相手だけに送ってください。</p>
        </>
      )}
      <h3 className="settings-heading">メンバーの権限</h3>
      {rows.map((member) => (
        <Field key={member.id} label={`アカウント ${member.userId}`}>
          <select value={member.role} onChange={member.changeRole} disabled={!connected || busy}>
            <RoleOptions />
          </select>
        </Field>
      ))}
      <Button label="メンバー一覧を更新" isDisabled={!connected || busy} onClick={reload} />
      <h3 className="settings-heading">共有を停止</h3>
      <p>
        自分以外の全員と未使用の招待を失効し、今後の編集に使う鍵を更新します。
        必要な人は新しいリンクで再招待してください。取得済みの平文や過去の鍵は回収できません。
      </p>
      <Button
        label="全員への共有を停止して鍵を更新"
        isLoading={busy}
        isDisabled={!connected}
        onClick={revoke}
      />
    </>
  );
}

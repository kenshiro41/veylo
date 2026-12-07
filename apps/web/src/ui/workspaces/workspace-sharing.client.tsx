import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type ChangeEvent, type ComponentProps, useState } from "react";
import * as v from "valibot";
import { useVault, inviteToWorkspace, stopSharing } from "@/application/vault.client";
import { invitationHashPrefix } from "@/application/workspaces/workspace-invitation.client";
import type { useAsyncAction } from "@/ui/hooks/use-async-action";
import { Button } from "@/ui/primitives/button.client";
import { Field } from "@/ui/primitives/field.client";
import { SectionHeading } from "@/ui/primitives/section-heading.client";
import { queryKeys } from "@/ui/query-client";
import { api } from "@veylo/api-client";
import { type WorkspaceMember, type WorkspaceRole, workspaceRoleSchema } from "@veylo/shared";
import styles from "@/ui/primitives/surface.module.css";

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
    setRole(v.parse(workspaceRoleSchema, event.target.value));
    setInvitation("");
  };
  const rows = members.map((member) => {
    const changeRole = (event: ChangeEvent<HTMLSelectElement>) => {
      const memberId = member.id;
      if (!memberId) return;
      const next = v.parse(workspaceRoleSchema, event.target.value);
      return perform(
        () => updateRoleMutation.mutateAsync({ memberId, role: next }),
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
      <SectionHeading>メンバーを招待</SectionHeading>
      <p>招待リンクは7日間有効で、1回だけ使えます。</p>
      <Field label="招待するメンバーの権限">
        <select value={role} onChange={changeInviteRole} disabled={!connected || busy}>
          <RoleOptions />
        </select>
      </Field>
      <Button label="招待リンクを発行" busy={busy} disabled={!connected} onClick={issue} />
      {invitation && (
        <>
          <Field label="招待リンク">
            <textarea value={invitation} readOnly rows={3} spellCheck={false} />
          </Field>
          <Button label="招待リンクをコピー" onClick={copy} />
          <p className={styles.muted}>招待リンクは、参加してほしい相手だけに送ってください。</p>
        </>
      )}
      <SectionHeading>メンバーの権限</SectionHeading>
      {rows.map((member) => (
        <Field key={member.id} label={`アカウント ${member.userId}`}>
          <select value={member.role} onChange={member.changeRole} disabled={!connected || busy}>
            <RoleOptions />
          </select>
        </Field>
      ))}
      <Button label="メンバー一覧を更新" disabled={!connected || busy} onClick={reload} />
      <SectionHeading>共有を停止</SectionHeading>
      <p>
        自分以外の全メンバーのアクセス権と未使用の招待を無効化し、今後の編集に使う鍵を更新します。
        必要なメンバーは新しいリンクで再招待してください。すでに取得された復号済みデータ・暗号文・過去の鍵は回収できません。
      </p>
      <Button
        label="全員への共有を停止して鍵を更新"
        variant="destructive"
        busy={busy}
        disabled={!connected}
        onClick={revoke}
      />
    </>
  );
}

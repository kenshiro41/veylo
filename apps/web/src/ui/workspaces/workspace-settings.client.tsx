import { type SubmitEvent, type ChangeEvent, type ComponentProps, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  type Workspace,
  type WorkspaceMember,
  type WorkspaceRole,
  workspaceRoleSchema,
} from "@veylo/shared";
import { api } from "@veylo/api-client";
import { useShallow } from "zustand/react/shallow";
import { Button } from "@astryxdesign/core/Button";
import {
  useVault,
  checkApproval,
  connect,
  createWorkspace,
  renameWorkspace,
  inviteToWorkspace,
  joinWorkspace,
  stopSharing,
} from "../../application/vault.client";
import { invitationHashPrefix } from "../../application/workspaces/workspace-invitation.client";
import { Field } from "../components.client";
import { queryKeys } from "../query-client";
import { useAsyncAction } from "../hooks/use-async-action";
function useWorkspaceSettingsModel({ devices }: { devices: () => void }) {
  const state = useVault(
    useShallow((candidateState) => ({
      workspaces: candidateState.workspaces,
      workspaceId: candidateState.workspaceId,
      bundle: candidateState.bundle,
      session: candidateState.session,
      pendingKeys: !!candidateState.pendingKeys,
    })),
  );
  const current = state.workspaces.find((w) => w.id === state.workspaceId);
  const currentKey = current ? `${current.id}:${current.name}` : "";
  const [newName, setNewName] = useState("");
  const [code, setCode] = useState("");
  const { busy, message, perform } = useAsyncAction();
  const owner = current?.ownerId === state.bundle?.id;
  const connected = !!state.session?.approved && !state.pendingKeys;
  const handleSubmit = (e: SubmitEvent<HTMLFormElement>) => {
    e.preventDefault();
    return perform(
      () => createWorkspace(newName),
      "ワークスペースを作成しました",
      () => setNewName(""),
    );
  };
  const handleChange: NonNullable<ComponentProps<"input">["onChange"]> = (e) =>
    setNewName(e.target.value);
  const handleSubmit2 = (e: SubmitEvent<HTMLFormElement>) => {
    e.preventDefault();
    return perform(
      () => joinWorkspace(code),
      "ワークスペースに参加しました",
      () => setCode(""),
    );
  };
  const handleChange2: NonNullable<ComponentProps<"textarea">["onChange"]> = (e) =>
    setCode(e.target.value);
  return {
    currentKey,
    current,
    accountId: state.bundle?.id,
    owner,
    busy,
    perform,
    connected,
    devices,
    handleSubmit,
    newName,
    handleChange,
    handleSubmit2,
    code,
    handleChange2,
    message,
  };
}
export default function WorkspaceSettings({ devices }: { devices: () => void }) {
  const {
    currentKey,
    current,
    accountId,
    owner,
    busy,
    perform,
    connected,
    handleSubmit,
    newName,
    handleChange,
    handleSubmit2,
    code,
    handleChange2,
    message,
  } = useWorkspaceSettingsModel({ devices });
  return (
    <>
      <WorkspaceName
        key={`name:${currentKey}`}
        current={current}
        owner={owner}
        busy={busy}
        perform={perform}
      />
      {!connected && <WorkspaceConnection devices={devices} busy={busy} perform={perform} />}
      <h3 className="settings-heading">ワークスペースを作成</h3>
      <p>ワークスペースごとにメモを分けられます。作成後に他の人を招待できます。</p>
      <form onSubmit={handleSubmit}>
        <Field label="新しいワークスペース名">
          <input value={newName} onChange={handleChange} required maxLength={100} disabled={busy} />
        </Field>
        <Button
          label="ワークスペースを作成"
          type="submit"
          variant="primary"
          isLoading={busy}
          isDisabled={!connected}
        />
      </form>
      {current?.access && owner && (
        <WorkspaceSharing
          key={`sharing:${current.id}`}
          workspaceId={current.id}
          connected={connected}
          busy={busy}
          perform={perform}
        />
      )}
      {current?.access && !owner && (
        <Field label="自分のアカウントID">
          <input readOnly value={accountId ?? ""} />
        </Field>
      )}
      <h3 className="settings-heading">ワークスペースに参加</h3>
      <form onSubmit={handleSubmit2}>
        <Field label="受け取った招待リンクまたはコード">
          <textarea
            value={code}
            onChange={handleChange2}
            required
            rows={3}
            disabled={busy}
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
          />
        </Field>
        <Button
          label="ワークスペースに参加"
          type="submit"
          isLoading={busy}
          isDisabled={!connected}
        />
      </form>
      {message && <output className="success">{message}</output>}
    </>
  );
}
function useWorkspaceConnection(perform: ReturnType<typeof useAsyncAction>["perform"]) {
  const session = useVault((state) => state.session);
  const loginOrCheck = () =>
    perform(async () => {
      if (session) await checkApproval();
      else await connect("login");
    });
  return { session, loginOrCheck };
}
function WorkspaceConnection({
  devices,
  busy,
  perform,
}: {
  devices: () => void;
  busy: boolean;
  perform: ReturnType<typeof useAsyncAction>["perform"];
}) {
  const { session, loginOrCheck } = useWorkspaceConnection(perform);
  if (session?.approved)
    return <p className="notice">クラウドの鍵で保管庫を解除すると、作成・招待・参加ができます。</p>;
  return (
    <div className="notice">
      <p>
        {session
          ? "別の承認済み端末でこの端末を承認してください。"
          : "作成・招待・参加には、パスキーでログインしてください。"}
      </p>
      <Button
        label={session ? "承認状態を確認" : "パスキーでログイン"}
        isLoading={busy}
        onClick={loginOrCheck}
      />
      <Button label="端末管理を開く" onClick={devices} />
    </div>
  );
}
function useWorkspaceNameModel({
  current,
  owner,
  busy,
  perform,
}: {
  current: (Workspace & { name: string }) | undefined;
  owner: boolean;
  busy: boolean;
  perform: ReturnType<typeof useAsyncAction>["perform"];
}) {
  const [name, setName] = useState(current?.name ?? "");
  const handleSubmit3 = (e: SubmitEvent<HTMLFormElement>) => {
    e.preventDefault();
    return perform(() => renameWorkspace(name), "名前を変更しました");
  };
  const handleChange3: NonNullable<ComponentProps<"input">["onChange"]> = (e) =>
    setName(e.target.value);
  return { current, owner, handleSubmit3, name, handleChange3, busy };
}
function WorkspaceName({
  current,
  owner,
  busy,
  perform,
}: {
  current: (Workspace & { name: string }) | undefined;
  owner: boolean;
  busy: boolean;
  perform: ReturnType<typeof useAsyncAction>["perform"];
}) {
  const { handleSubmit3, name, handleChange3 } = useWorkspaceNameModel({
    current,
    owner,
    busy,
    perform,
  });
  return (
    <>
      <h3 className="settings-heading">現在のワークスペース</h3>
      <p>
        {current?.access
          ? owner
            ? "共有ワークスペース · 所有者"
            : `共有ワークスペース · ${current.role === "viewer" ? "閲覧のみ" : "編集可"}`
          : "個人ワークスペース · 自分専用"}
      </p>
      <form onSubmit={handleSubmit3}>
        <Field label="ワークスペース名">
          <input
            value={name}
            onChange={handleChange3}
            required
            maxLength={100}
            disabled={!owner || busy}
          />
        </Field>
        {owner ? (
          <Button label="名前を保存" type="submit" isLoading={busy} />
        ) : (
          <p className="muted">名前は所有者が変更できます。</p>
        )}
      </form>
    </>
  );
}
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
    setRole(workspaceRoleSchema.parse(event.target.value));
    setInvitation("");
  };
  const rows = members.map((member) => {
    const changeRole = (event: ChangeEvent<HTMLSelectElement>) => {
      const next = workspaceRoleSchema.parse(event.target.value);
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
function WorkspaceSharing({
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

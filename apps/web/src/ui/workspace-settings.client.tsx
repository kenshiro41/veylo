import { type SubmitEvent, type ComponentProps, useState } from "react";
import { type Workspace } from "@veylo/shared";
import { useShallow } from "zustand/react/shallow";
import { Button } from "@astryxdesign/core/Button";
import {
  useVault,
  createWorkspace,
  renameWorkspace,
  inviteToWorkspace,
  joinWorkspace,
  stopSharing,
} from "../application/vault.client";
import { invitationHashPrefix } from "../application/workspace-invitation.client";
import { Field } from "./components.client";
import { useAsyncAction } from "./use-async-action";
function useWorkspaceSettingsModel({ devices }: { devices: () => void }) {
  const state = useVault(
    useShallow((candidateState) => ({
      workspaces: candidateState.workspaces,
      workspaceId: candidateState.workspaceId,
      bundle: candidateState.bundle,
      cloud: candidateState.cloud,
      approved: candidateState.approved,
    })),
  );
  const current = state.workspaces.find((w) => w.id === state.workspaceId);
  const currentKey = current ? `${current.id}:${current.name}` : "";
  const [newName, setNewName] = useState("");
  const [code, setCode] = useState("");
  const { busy, message, perform } = useAsyncAction();
  const owner = current?.ownerId === state.bundle?.id;
  const connected = state.cloud && state.approved;
  const handleSubmit = (e: SubmitEvent<HTMLFormElement>) => {
    e.preventDefault();
    return perform(async () => {
      await createWorkspace(newName);
      setNewName("");
    }, "ワークスペースを作成しました");
  };
  const handleChange: NonNullable<ComponentProps<"input">["onChange"]> = (e) =>
    setNewName(e.target.value);
  const handleSubmit2 = (e: SubmitEvent<HTMLFormElement>) => {
    e.preventDefault();
    return perform(async () => {
      await joinWorkspace(code);
      setCode("");
    }, "ワークスペースに参加しました");
  };
  const handleChange2: NonNullable<ComponentProps<"textarea">["onChange"]> = (e) =>
    setCode(e.target.value);
  return {
    currentKey,
    current,
    owner,
    busy,
    perform,
    connected,
    devices,
    handleSubmit: handleSubmit,
    newName,
    handleChange: handleChange,
    handleSubmit2: handleSubmit2,
    code,
    handleChange2: handleChange2,
    message,
  };
}
export default function WorkspaceSettings({ devices }: { devices: () => void }) {
  const {
    currentKey,
    current,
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
      {!connected && (
        <div className="notice">
          <p>作成・招待・参加には、パスキーでのログインと端末の承認が必要です。</p>
          <Button label="端末管理を開く" onClick={devices} />
        </div>
      )}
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
          key={`sharing:${currentKey}`}
          connected={connected}
          busy={busy}
          perform={perform}
        />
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
  return { current, owner, handleSubmit3: handleSubmit3, name, handleChange3: handleChange3, busy };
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
            : "共有ワークスペース · メンバー"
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
  connected,
  busy,
  perform,
}: {
  connected: boolean;
  busy: boolean;
  perform: ReturnType<typeof useAsyncAction>["perform"];
}) {
  const [invitation, setInvitation] = useState("");
  const issue = () =>
    perform(inviteToWorkspace, "招待リンクを発行しました", (code) => {
      setInvitation(`${location.origin}/${invitationHashPrefix}${code}`);
    });
  const copy = () =>
    perform(() => navigator.clipboard.writeText(invitation), "招待リンクをコピーしました");
  const revoke = () =>
    perform(async () => {
      await stopSharing();
      setInvitation("");
    }, "共有を停止して鍵を更新しました");
  return {
    busy,
    connected,
    issue,
    invitation,
    copy,
    revoke,
  };
}
function WorkspaceSharing({
  connected,
  busy,
  perform,
}: {
  connected: boolean;
  busy: boolean;
  perform: ReturnType<typeof useAsyncAction>["perform"];
}) {
  const { issue, invitation, copy, revoke } = useWorkspaceSharingModel({
    connected,
    busy,
    perform,
  });
  return (
    <>
      <h3 className="settings-heading">メンバーを招待</h3>
      <p>
        参加者はこのワークスペースのすべてのメモを閲覧・編集できます。招待リンクは7日間有効で、1回だけ使えます。
      </p>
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

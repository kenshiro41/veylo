import { Button } from "@astryxdesign/core/Button";
import { shallow } from "@tanstack/react-store";
import { type SubmitEvent, type ComponentProps, useState } from "react";
import {
  useVault,
  checkApproval,
  connect,
  createWorkspace,
  renameWorkspace,
  joinWorkspace,
} from "@/application/vault.client";
import { Field } from "@/ui/components.client";
import { useAsyncAction } from "@/ui/hooks/use-async-action";
import { WorkspaceSharing } from "@/ui/workspaces/workspace-sharing.client";
import { type Workspace } from "@veylo/shared";
function useWorkspaceSettingsModel({ devices }: { devices: () => void }) {
  const state = useVault(
    (candidateState) => ({
      workspaces: candidateState.workspaces,
      workspaceId: candidateState.workspaceId,
      bundle: candidateState.bundle,
      session: candidateState.session,
      pendingKeys: !!candidateState.pendingKeys,
    }),
    { compare: shallow },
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

import { useState } from "react";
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
import type { Workspace } from "@veylo/shared";
import { Field } from "./components.client";
import { useAsyncAction } from "./use-async-action";

export default function WorkspaceSettings({ devices }: { devices: () => void }) {
  const state = useVault(
    useShallow((state) => ({
      workspaces: state.workspaces,
      workspaceId: state.workspaceId,
      bundle: state.bundle,
      cloud: state.cloud,
      approved: state.approved,
    })),
  );
  const current = state.workspaces.find((w) => w.id === state.workspaceId);
  const currentKey = current ? `${current.id}:${current.name}` : "";
  const [newName, setNewName] = useState("");
  const [code, setCode] = useState("");
  const { busy, message, perform } = useAsyncAction();
  const owner = current?.ownerId === state.bundle?.id;
  const connected = state.cloud && state.approved;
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
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void perform(async () => {
            await createWorkspace(newName);
            setNewName("");
          }, "ワークスペースを作成しました");
        }}
      >
        <Field label="新しいワークスペース名">
          <input
            value={newName}
            onChange={(e) => setNewName(e.target.value)}
            required
            maxLength={100}
            disabled={busy}
          />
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
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void perform(async () => {
            await joinWorkspace(code);
            setCode("");
          }, "ワークスペースに参加しました");
        }}
      >
        <Field label="受け取った招待コード">
          <textarea
            value={code}
            onChange={(e) => setCode(e.target.value)}
            required
            rows={3}
            disabled={busy}
          />
        </Field>
        <Button
          label="ワークスペースに参加"
          type="submit"
          isLoading={busy}
          isDisabled={!connected}
        />
      </form>
      {message && (
        <p role="status" className="success">
          {message}
        </p>
      )}
    </>
  );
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
  const [name, setName] = useState(current?.name ?? "");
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
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void perform(() => renameWorkspace(name), "名前を変更しました");
        }}
      >
        <Field label="ワークスペース名">
          <input
            value={name}
            onChange={(e) => setName(e.target.value)}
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
function WorkspaceSharing({
  connected,
  busy,
  perform,
}: {
  connected: boolean;
  busy: boolean;
  perform: ReturnType<typeof useAsyncAction>["perform"];
}) {
  const [invitation, setInvitation] = useState("");
  return (
    <>
      <h3 className="settings-heading">メンバーを招待</h3>
      <p>
        参加者はこのワークスペースのすべてのメモを閲覧・編集できます。招待コードは7日間有効で、1回だけ使えます。
      </p>
      <Button
        label="招待コードを発行"
        isLoading={busy}
        isDisabled={!connected}
        onClick={() =>
          void perform(async () => {
            setInvitation(await inviteToWorkspace());
          }, "招待コードを発行しました")
        }
      />
      {invitation && (
        <>
          <Field label="招待コード">
            <textarea value={invitation} readOnly rows={3} />
          </Field>
          <Button
            label="招待コードをコピー"
            onClick={() =>
              void perform(
                () => navigator.clipboard.writeText(invitation),
                "招待コードをコピーしました",
              )
            }
          />
          <p className="muted">参加してほしい相手に、このコードを安全な方法で伝えてください。</p>
        </>
      )}
      <h3 className="settings-heading">共有を停止</h3>
      <p>
        自分以外の全員と未使用の招待コードを失効し、今後の編集に使う鍵を更新します。
        必要な人は新しいコードで再招待してください。取得済みの平文や過去の鍵は回収できません。
      </p>
      <Button
        label="全員への共有を停止して鍵を更新"
        isLoading={busy}
        isDisabled={!connected}
        onClick={() =>
          void perform(async () => {
            await stopSharing();
            setInvitation("");
          }, "共有を停止して鍵を更新しました")
        }
      />
    </>
  );
}

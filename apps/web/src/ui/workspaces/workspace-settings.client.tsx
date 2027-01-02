import { shallow } from "@tanstack/react-store";
import { type SubmitEvent, type ComponentProps, type KeyboardEvent, useRef, useState } from "react";
import {
  useVault,
  isWorkspaceReadOnly,
  checkApproval,
  connect,
  createWorkspace,
  renameWorkspace,
  joinWorkspace,
  leaveWorkspace,
} from "@/application/vault.client";
import { useAsyncAction } from "@/ui/hooks/use-async-action";
import { useOnlineStatus } from "@/ui/hooks/use-online-status";
import { Button } from "@/ui/primitives/button.client";
import { Field } from "@/ui/primitives/field.client";
import { Notice } from "@/ui/primitives/notice.client";
import { SectionHeading } from "@/ui/primitives/section-heading.client";
import { HeldWorkspaceDraftsNotice } from "@/ui/workspaces/workspace-held-drafts.client";
import { WorkspaceSharing } from "@/ui/workspaces/workspace-sharing.client";
import { PQ_REVIEW, type Workspace } from "@veylo/shared";
import { DailyNoteSettings } from "./daily-note-settings.client";
import { WorkspaceAdmissionPanel } from "./workspace-admission.client";
import styles from "@/ui/primitives/surface.module.css";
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
  const connected =
    !!state.session?.approved && state.session.userId === state.bundle?.id && !state.pendingKeys;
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
  const dailyWorkspace = useVault((state) =>
    state.phase === "open" && !isWorkspaceReadOnly(state) ? state.workspaceId : null,
  );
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
      <WorkspaceManagement
        current={current}
        currentKey={currentKey}
        owner={owner}
        connected={connected}
        busy={busy}
        perform={perform}
        devices={devices}
      />
      {dailyWorkspace && <DailyNoteSettings key={dailyWorkspace} />}
      <SectionHeading>ワークスペースを作成</SectionHeading>
      <p>ワークスペースごとにページを分けられます。作成後に他の人を招待できます。</p>
      <form onSubmit={handleSubmit}>
        <Field label="新しいワークスペース名">
          <input value={newName} onChange={handleChange} required maxLength={100} disabled={busy} />
        </Field>
        <Button
          label="ワークスペースを作成"
          type="submit"
          variant="primary"
          busy={busy}
          disabled={!connected}
        />
      </form>
      <SectionHeading>ワークスペースに参加</SectionHeading>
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
        <Button label="ワークスペースに参加" type="submit" busy={busy} disabled={!connected} />
      </form>
      {message && <Notice variant="success">{message}</Notice>}
    </>
  );
}
type WorkspaceManagementProps = Pick<
  ReturnType<typeof useWorkspaceSettingsModel>,
  "current" | "currentKey" | "owner" | "connected" | "busy" | "perform" | "devices"
>;

function useWorkspaceManagement(connected: boolean) {
  const currentHeading = useRef<HTMLElement>(null);
  const online = useOnlineStatus();
  const focusCurrent = () => currentHeading.current?.focus();
  return { currentHeading, focusCurrent, online: connected && online };
}

function WorkspaceManagement({
  current,
  currentKey,
  owner,
  connected,
  busy,
  perform,
  devices,
}: WorkspaceManagementProps) {
  const { currentHeading, online, focusCurrent } = useWorkspaceManagement(connected);
  const shared = current?.access || current?.grantRequired ? current : undefined;
  return (
    <>
      <section ref={currentHeading} tabIndex={-1} aria-label="現在のワークスペース">
        <WorkspaceName
          key={`name:${currentKey}`}
          current={current}
          owner={owner}
          shared={Boolean(shared)}
          busy={busy}
          perform={perform}
        />
      </section>
      {!connected && <WorkspaceConnection devices={devices} busy={busy} perform={perform} />}
      {shared && (
        <WorkspaceSharing
          key={shared.id}
          workspace={shared}
          owner={owner}
          connected={online}
          busy={busy}
          perform={perform}
        />
      )}
      {shared?.membershipId && !owner && (
        <WorkspaceLeave
          key={shared.membershipId}
          workspaceId={shared.id}
          membershipId={shared.membershipId}
          name={shared.name}
          connected={online}
          busy={busy}
          perform={perform}
          onLeft={focusCurrent}
        />
      )}
      {(import.meta.env.DEV || PQ_REVIEW) && online && (
        <WorkspaceAdmissionPanel key={currentKey} busy={busy} perform={perform} />
      )}
      <HeldWorkspaceDraftsNotice connected={online} busy={busy} perform={perform} />
    </>
  );
}

type WorkspaceLeaveProps = {
  workspaceId: string;
  membershipId: string;
  name: string;
  connected: boolean;
  onLeft: () => void;
} & Pick<ReturnType<typeof useAsyncAction>, "busy" | "perform">;

function useWorkspaceLeave({
  workspaceId,
  membershipId,
  busy,
  perform,
  onLeft,
}: WorkspaceLeaveProps) {
  const [confirming, setConfirming] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const toggle = () => setConfirming(!confirming);
  const cancel = () => {
    setConfirming(false);
    trigger.current?.focus();
  };
  const leave = () =>
    perform(
      () => leaveWorkspace(workspaceId, membershipId),
      "ワークスペースから脱退しました",
      onLeft,
    );
  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (event.key !== "Escape" || !confirming || busy) return;
    event.preventDefault();
    event.stopPropagation();
    cancel();
  };
  return { confirming, trigger, toggle, cancel, leave, onKeyDown };
}

function WorkspaceLeave(props: WorkspaceLeaveProps) {
  const { name, busy, connected } = props;
  const { confirming, trigger, toggle, cancel, leave, onKeyDown } = useWorkspaceLeave(props);
  if (!import.meta.env.DEV) return null;
  return (
    <>
      <SectionHeading>脱退</SectionHeading>
      <Button
        ref={trigger}
        label="ワークスペースから脱退"
        aria-expanded={confirming}
        disabled={!connected || busy}
        onClick={toggle}
        onKeyDown={onKeyDown}
      />
      {confirming && (
        <>
          <p>
            「{name}」へのアクセスをすぐに失います。未同期の変更はこの端末に保持します。
            共有鍵が更新されるまで、残ったメンバーの変更はクラウドに送信されません。
          </p>
          <div className={styles.actionsCompact}>
            <Button label="キャンセル" disabled={busy} onClick={cancel} onKeyDown={onKeyDown} />
            <Button
              label="パスキーで確認して脱退"
              variant="destructive"
              busy={busy}
              disabled={!connected}
              onClick={leave}
              onKeyDown={onKeyDown}
            />
          </div>
        </>
      )}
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
  if (session?.approved) {
    return <Notice>クラウドの鍵で保管庫を解除すると、作成・招待・参加ができます。</Notice>;
  }
  return (
    <Notice block>
      <p>
        {session
          ? "別の承認済み端末でこの端末を承認してください。"
          : "作成・招待・参加には、パスキーでログインしてください。"}
      </p>
      <div className={styles.actionsCompact}>
        <Button
          label={session ? "承認状態を確認" : "パスキーでログイン"}
          busy={busy}
          onClick={loginOrCheck}
        />
        <Button label="端末管理を開く" onClick={devices} />
      </div>
    </Notice>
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
function workspaceNameScope(shared: boolean, owner: boolean, role: Workspace["role"]) {
  if (!shared) return "個人ワークスペース · 自分専用";
  if (owner) return "共有ワークスペース · 所有者";
  return `共有ワークスペース · ${role === "viewer" ? "閲覧のみ" : "編集可"}`;
}

function WorkspaceName({
  current,
  owner,
  shared,
  busy,
  perform,
}: {
  current: (Workspace & { name: string }) | undefined;
  owner: boolean;
  shared: boolean;
  busy: boolean;
  perform: ReturnType<typeof useAsyncAction>["perform"];
}) {
  const { handleSubmit3, name, handleChange3 } = useWorkspaceNameModel({
    current,
    owner,
    busy,
    perform,
  });
  const pending = Boolean(current?.rotationPending || current?.keyPending);
  return (
    <>
      <SectionHeading first>現在のワークスペース</SectionHeading>
      <p>{workspaceNameScope(shared, owner, current?.role)}</p>
      <form onSubmit={handleSubmit3}>
        <Field label="ワークスペース名">
          <input
            value={name}
            onChange={handleChange3}
            required
            maxLength={100}
            disabled={!owner || busy || pending}
          />
        </Field>
        {owner ? (
          <Button label="名前を保存" type="submit" busy={busy} disabled={pending} />
        ) : (
          <p className={styles.muted}>名前は所有者が変更できます。</p>
        )}
      </form>
    </>
  );
}

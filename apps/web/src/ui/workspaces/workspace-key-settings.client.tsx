import { useRef, useState, type ChangeEvent, type KeyboardEvent, type MouseEvent } from "react";
import {
  departedWorkspaceMembers,
  previewWorkspaceRosterChange,
  removeWorkspaceMembers,
  rotateWorkspaceKeys,
  stopSharing,
  verifyWorkspaceDeviceCode,
  workspaceVerificationCode,
} from "@/application/vault.client";
import { type useAsyncAction } from "@/ui/hooks/use-async-action";
import { Button } from "@/ui/primitives/button.client";
import { Field } from "@/ui/primitives/field.client";
import { Notice } from "@/ui/primitives/notice.client";
import { SectionHeading } from "@/ui/primitives/section-heading.client";
import { type Workspace, type WorkspaceMember } from "@veylo/shared";
import { roleLabels } from "./workspace-role-options.client";
import { WorkspaceRotationSubmit } from "./workspace-rotation-submit.client";
import surface from "@/ui/primitives/surface.module.css";

type Actions = Pick<ReturnType<typeof useAsyncAction>, "busy" | "perform">;

type VerificationProps = Actions & {
  workspace: Workspace;
  owner: boolean;
  members: WorkspaceMember[];
};

function useDeviceVerification({ workspace, perform }: VerificationProps) {
  const [ownCode, setOwnCode] = useState("");
  const [code, setCode] = useState("");
  const [peer, setPeer] = useState(workspace.ownerId);
  const showCode = () => perform(() => workspaceVerificationCode(workspace.id), "", setOwnCode);
  const changeCode = (event: ChangeEvent<HTMLTextAreaElement>) => setCode(event.target.value);
  const changePeer = (event: ChangeEvent<HTMLSelectElement>) => setPeer(event.target.value);
  const verify = () =>
    perform(
      () => verifyWorkspaceDeviceCode(workspace.id, peer, code),
      "端末を照合しました",
      () => setCode(""),
    );

  return { ownCode, code, peer, showCode, changeCode, changePeer, verify };
}

export function WorkspaceDeviceVerification(props: VerificationProps) {
  const { workspace, owner, members, busy } = props;
  const { ownCode, code, peer, showCode, changeCode, changePeer, verify } =
    useDeviceVerification(props);
  return (
    <details>
      <summary>鍵の受け取りに使う端末を照合</summary>
      <p>照合コードは対面、または相手本人と確認できる連絡経路で交換してください。</p>
      <Button label="この端末の照合コードを表示" busy={busy} onClick={showCode} />
      {ownCode && (
        <Field label="この端末の照合コード">
          <textarea readOnly value={ownCode} rows={3} spellCheck={false} />
        </Field>
      )}
      {owner && (
        <Field label="照合するアカウント">
          <select value={peer} onChange={changePeer} disabled={busy}>
            <option value={workspace.ownerId}>所有者の別端末</option>
            {members.map(({ userId }) => (
              <option key={userId} value={userId}>
                {userId}
              </option>
            ))}
          </select>
        </Field>
      )}
      <Field label={owner ? "相手の端末の照合コード" : "所有者の端末の照合コード"}>
        <textarea value={code} onChange={changeCode} rows={3} spellCheck={false} disabled={busy} />
      </Field>
      <Button label="端末を照合" busy={busy} disabled={!code.trim()} onClick={verify} />
    </details>
  );
}

type RotationKind = "keep" | "remove" | "stop";
type RotationPreview = Awaited<ReturnType<typeof previewWorkspaceRosterChange>>;

function useWorkspaceKeyRotation(props: RotationProps) {
  const { workspaceId, selected, reload, perform, busy, allowStop } = props;
  const [confirming, setConfirming] = useState<RotationKind>();
  const [preview, setPreview] = useState<RotationPreview>();
  const trigger = useRef<HTMLButtonElement>(null);
  const open = (kind: RotationKind, event: MouseEvent<HTMLButtonElement>) => {
    trigger.current = event.currentTarget;
    setPreview(undefined);
    setConfirming(kind);
  };
  const keep = (event: MouseEvent<HTMLButtonElement>) => open("keep", event);
  const remove = (event: MouseEvent<HTMLButtonElement>) => open("remove", event);
  const stop = (event: MouseEvent<HTMLButtonElement>) => open("stop", event);
  const cancel = () => {
    setConfirming(undefined);
    setPreview(undefined);
    trigger.current?.focus();
  };
  const inspectInitial = () =>
    perform(
      () =>
        previewWorkspaceRosterChange(
          workspaceId,
          undefined,
          confirming === "remove" ? selected.flatMap(({ id }) => (id ? [id] : [])) : [],
        ),
      "",
      setPreview,
    );
  const apply = (recoveryKey?: string) =>
    perform(
      async () => {
        if (preview) {
          await rotateWorkspaceKeys(workspaceId, preview.approval, recoveryKey);
        } else if (confirming === "stop") {
          await stopSharing(recoveryKey);
        } else if (confirming === "remove") {
          const ids = selected.flatMap(({ id }) => (id ? [id] : []));
          if (!ids.length) throw new Error("削除対象のメンバーを選択してください");
          await removeWorkspaceMembers(workspaceId, ids, recoveryKey);
        } else {
          await rotateWorkspaceKeys(workspaceId, undefined, recoveryKey);
        }
        await reload();
      },
      "共有鍵を更新しました",
      cancel,
    );
  const escape = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key !== "Escape" || !confirming || busy) return;
    event.preventDefault();
    event.stopPropagation();
    cancel();
  };
  return {
    confirming,
    keep,
    remove,
    stop,
    cancel,
    apply: allowStop || preview ? apply : inspectInitial,
    escape,
    preview,
  };
}

type RotationProps = Actions & {
  workspaceId: string;
  connected: boolean;
  selected: WorkspaceMember[];
  reload: () => Promise<unknown>;
  allowStop: boolean;
  rotationPending?: boolean;
};

export function WorkspaceKeyRotation(props: RotationProps) {
  return (
    <>
      {props.allowStop && props.rotationPending && props.connected && (
        <WorkspaceDepartureRecovery {...props} />
      )}
      {props.allowStop && props.connected && <WorkspaceRosterChange {...props} />}
      <WorkspaceRotationControls {...props} />
    </>
  );
}

function WorkspaceRotationControls(props: RotationProps) {
  const { busy, connected, selected, allowStop } = props;
  const controls = useWorkspaceKeyRotation(props);
  const { confirming, keep, remove, stop, escape } = controls;
  return (
    <section aria-label="共有鍵">
      <SectionHeading>共有鍵</SectionHeading>
      <div className={surface.actionsCompact}>
        <Button
          label="メンバーを維持して鍵を更新"
          onClick={keep}
          onKeyDown={escape}
          disabled={busy || !connected}
        />
        <Button
          label="選択したメンバーを削除"
          onClick={remove}
          onKeyDown={escape}
          disabled={busy || !connected || !selected.length}
        />
        {allowStop && (
          <Button
            label="全員への共有を停止して鍵を更新"
            onClick={stop}
            onKeyDown={escape}
            disabled={busy || !connected}
          />
        )}
      </div>
      {confirming && <WorkspaceRotationConfirmation {...props} controls={controls} />}
    </section>
  );
}

function WorkspaceRotationConfirmation({
  busy,
  connected,
  selected,
  allowStop,
  controls,
}: RotationProps & { controls: ReturnType<typeof useWorkspaceKeyRotation> }) {
  const { confirming, cancel, apply, escape, preview } = controls;
  const label = allowStop || preview ? "パスキーで確認して鍵を更新" : "配布先を確認";
  return (
    <>
      {confirming === "remove" && (
        <p>アクセスを失うアカウント {selected.map(({ userId }) => userId).join("、")}</p>
      )}
      {confirming === "stop" && <p>自分以外の全メンバーがアクセスを失います。</p>}
      <Notice>未使用の招待は無効になります。取得済みのデータや過去の鍵は回収できません。</Notice>
      {preview && (
        <>
          <RosterSummary label="初回配布先" roster={preview.approval.roster} />
          <p>除外する参加ID: {preview.approval.removedIds.join("、")}</p>
          <Notice>参加ID、権限、端末を本人と確認し、配布先として承認してください。</Notice>
        </>
      )}
      <div className={surface.actionsCompact}>
        <Button label="キャンセル" disabled={busy} onClick={cancel} onKeyDown={escape} />
        <WorkspaceRotationSubmit
          key={confirming}
          offerRecovery={allowStop || Boolean(preview)}
          label={label}
          variant={confirming === "keep" ? "primary" : "destructive"}
          busy={busy}
          disabled={!connected}
          submit={apply}
          onKeyDown={escape}
        />
      </div>
    </>
  );
}

function useWorkspaceDepartureRecovery({ workspaceId, perform, reload }: RotationProps) {
  const [departed, setDeparted] = useState<Awaited<ReturnType<typeof departedWorkspaceMembers>>>();
  const inspect = () => perform(() => departedWorkspaceMembers(workspaceId), "", setDeparted);
  const cancel = () => setDeparted(undefined);
  const apply = (recoveryKey?: string) =>
    perform(
      async () => {
        await removeWorkspaceMembers(
          workspaceId,
          (departed ?? []).map(({ membershipId }) => membershipId),
          recoveryKey,
        );
        await reload();
      },
      "共有鍵を更新しました",
      cancel,
    );
  return { departed, inspect, cancel, apply };
}

function WorkspaceDepartureRecovery(props: RotationProps) {
  const { busy } = props;
  const { departed, inspect, cancel, apply } = useWorkspaceDepartureRecovery(props);
  return (
    <section aria-label="脱退済みメンバーの確認">
      <Button label="脱退済みの参加資格を確認" busy={busy} onClick={inspect} />
      {departed && (
        <>
          {departed.length === 0 ? (
            <Notice>確認できる脱退済みの参加資格はありません。</Notice>
          ) : (
            <>
              <p>署名済みの参加資格から次のアカウントを除外します。</p>
              <ul>
                {departed.map(({ membershipId, userId }) => (
                  <li key={membershipId}>
                    {userId} · {membershipId}
                  </li>
                ))}
              </ul>
              <WorkspaceRotationSubmit
                label="パスキーで確認して除外・鍵更新"
                busy={busy}
                submit={apply}
              />
            </>
          )}
          <Button label="キャンセル" disabled={busy} onClick={cancel} />
        </>
      )}
    </section>
  );
}

function useWorkspaceRosterChange({ workspaceId, perform, reload }: RotationProps) {
  const [preview, setPreview] =
    useState<Awaited<ReturnType<typeof previewWorkspaceRosterChange>>>();
  const inspect = () => perform(() => previewWorkspaceRosterChange(workspaceId), "", setPreview);
  const cancel = () => setPreview(undefined);
  const apply = (recoveryKey?: string) =>
    perform(
      async () => {
        if (!preview) throw new Error("参加資格の変更を確認してください");
        await rotateWorkspaceKeys(workspaceId, preview.approval, recoveryKey);
        await reload();
      },
      "参加資格を確認して共有鍵を更新しました",
      cancel,
    );
  return { preview, inspect, cancel, apply };
}

function WorkspaceRosterChange(props: RotationProps) {
  const { busy } = props;
  const { preview, inspect, cancel, apply } = useWorkspaceRosterChange(props);
  return (
    <section aria-label="署名済み参加資格の変更">
      <Button label="参加資格・端末の変更を確認" busy={busy} onClick={inspect} />
      {preview && (
        <>
          {preview.previous && <RosterSummary label="変更前" roster={preview.previous} />}
          <RosterSummary label="変更後" roster={preview.approval.roster} />
          <Notice>
            表示されたアカウント、権限、端末の変更を本人と確認してください。以前失効した端末は追加できません。
          </Notice>
          <WorkspaceRotationSubmit
            label="パスキーで変更を承認して鍵を更新"
            busy={busy}
            submit={apply}
          />
          <Button label="キャンセル" disabled={busy} onClick={cancel} />
        </>
      )}
    </section>
  );
}

export function RosterSummary({
  label,
  roster,
}: {
  label: string;
  roster: Awaited<ReturnType<typeof previewWorkspaceRosterChange>>["approval"]["roster"];
}) {
  return (
    <section aria-label={label}>
      <p>{label}</p>
      <ul>
        {roster.members.map((member) => (
          <li key={member.membershipId}>
            {member.userId} · {member.membershipId} · {roleLabels[member.role]}
            <ul>
              {roster.recipients
                .filter((device) => device.membershipId === member.membershipId)
                .map((device) => (
                  <li key={device.deviceId}>
                    {device.deviceId} · {device.keyFingerprint}
                  </li>
                ))}
            </ul>
          </li>
        ))}
      </ul>
    </section>
  );
}

export function LegacyWorkspaceStopSharing({
  busy,
  connected,
  revoke,
}: {
  busy: boolean;
  connected: boolean;
  revoke: () => unknown;
}) {
  return (
    <>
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

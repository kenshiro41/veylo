import { type ComponentProps, useState } from "react";
import { type RotationRecipients } from "@/application/devices/device-rotation.client";
import {
  generateRecoveryKey,
  isCloudAccount,
  rotate,
  rotationRecipients,
  switchWorkspace,
  useVault,
} from "@/application/vault.client";
import { useAsyncAction } from "@/ui/hooks/use-async-action";
import { type Panel, type PanelFocus } from "@/ui/panel";
import { Banner } from "@/ui/primitives/banner.client";
import { Button } from "@/ui/primitives/button.client";
import { SectionHeading } from "@/ui/primitives/section-heading.client";
import { RecoveryKeyField } from "@/ui/recovery-key-field.client";
import { Modal } from "@/ui/vault-dialog.client";
import { formatVerificationCode } from "@veylo/shared";
import surface from "@/ui/primitives/surface.module.css";
import styles from "@/ui/settings/settings.module.css";

function useRevocationRotation() {
  const followUp = useVault(({ session, bundle, approvalRequest, revocationRotation }) => {
    if (
      session?.approved &&
      bundle?.passkeyAccess &&
      bundle.id === session.userId &&
      !approvalRequest &&
      revocationRotation?.userId === session.userId &&
      revocationRotation.deviceId === session.deviceId
    ) {
      return revocationRotation;
    }
  });
  const workspaces = useVault((state) => state.workspaces);
  const notesKeyVersion = followUp?.notesKeyVersion;
  return {
    needsPersonalRotation: !!followUp && notesKeyVersion === undefined,
    workspaces:
      notesKeyVersion === undefined
        ? []
        : workspaces.filter(
            (workspace) =>
              workspace.ownerId === followUp?.userId &&
              workspace.access &&
              workspace.access.keyVersion < notesKeyVersion,
          ),
  };
}

export function RevocationRotationNotice({ onReview }: { onReview: () => void }) {
  const { needsPersonalRotation, workspaces } = useRevocationRotation();
  if (!needsPersonalRotation && !workspaces.length) return null;
  return (
    <Banner
      title={needsPersonalRotation ? "端末を失効しました" : "個人保管庫の鍵を更新しました"}
      action={<Button size="sm" label="鍵の更新を確認" onClick={onReview} />}
    >
      <p>
        {needsPersonalRotation
          ? "今後のメモを保護するため、個人保管庫の鍵を更新できます。"
          : "所有するワークスペースの鍵も更新できます。"}
      </p>
    </Banner>
  );
}

export function RevocationRotationPanel({
  close,
  open,
  finalFocus,
}: {
  close: () => void;
  open: (panel: Panel) => void;
  finalFocus?: PanelFocus;
}) {
  const action = useAsyncAction();
  const { needsPersonalRotation, workspaces } = useRevocationRotation();
  const showWorkspaceSettings = () => open("workspaces");
  const rows = workspaces.map(({ id, name }) => ({
    id,
    name,
    select: () => action.perform(() => switchWorkspace(id), "", showWorkspaceSettings),
  }));
  return (
    <Modal title="端末失効後の鍵更新" close={close} finalFocus={finalFocus}>
      {needsPersonalRotation ? (
        <RotationSettings {...action} />
      ) : (
        <>
          <SectionHeading first>所有するワークスペースの鍵を更新</SectionHeading>
          {rows.length ? (
            <>
              <p>
                ワークスペースを選び、「全員への共有を停止して鍵を更新」を実行してください。
                メンバーと未使用の招待は失効します。必要なメンバーは新しいリンクで再招待してください。
              </p>
              <div className={surface.actions}>
                {rows.map(({ id, name, select }) => (
                  <Button key={id} label={name} disabled={action.busy} onClick={select} />
                ))}
              </div>
            </>
          ) : (
            <output>更新が必要なワークスペースはありません。</output>
          )}
        </>
      )}
    </Modal>
  );
}

function useRecoveryReplacement(busy: boolean) {
  const [nextRecoveryKey, setNextRecoveryKey] = useState("");
  const [saved, setSaved] = useState("");
  const cancel = () => {
    setNextRecoveryKey("");
    setSaved("");
  };
  const start = () => setNextRecoveryKey(generateRecoveryKey());
  const confirm: NonNullable<ComponentProps<"input">["onChange"]> = (event) =>
    setSaved(event.target.value);
  const confirmed = saved.trim() === nextRecoveryKey;
  return { nextRecoveryKey, saved, cancel, start, confirm, confirmed, busy };
}

function RecoveryReplacement({
  nextRecoveryKey,
  saved,
  cancel,
  start,
  confirm,
  confirmed,
  busy,
}: ReturnType<typeof useRecoveryReplacement>) {
  const needsRegistration = useVault((state) => state.session?.hasRecoveryKey === false);
  if (needsRegistration) return <p>再発行の前に全端末喪失時の復旧を有効化してください。</p>;
  if (!nextRecoveryKey) {
    return <Button label="復旧キーも再発行する" disabled={busy} onClick={start} />;
  }
  return (
    <>
      <p>新しい復旧キーを安全な場所に保管し、保管先から再入力してください。</p>
      <code className={styles.recoveryKey} data-testid="new-recovery-key">
        {nextRecoveryKey}
      </code>
      <RecoveryKeyField
        label="保管した新しい復旧キー"
        value={saved}
        onChange={confirm}
        disabled={busy}
        required
      />
      {saved && !confirmed && <output>新しい復旧キーが一致しません。</output>}
      <p>
        更新後は古い復旧キーで保管庫を開けません。過去のバックアップには当時のキーが必要です。
        更新結果が分からない場合は再接続して確認するまで両方を保管してください。
      </p>
      <Button label="再発行を取り消す" disabled={busy} onClick={cancel} />
    </>
  );
}

function useRotationSettingsModel({
  busy,
  perform,
}: Pick<ReturnType<typeof useAsyncAction>, "busy" | "perform">) {
  const bundle = useVault((state) => state.bundle);
  const cloudAccount = useVault(isCloudAccount);
  const [recoveryKey, setRecoveryKey] = useState("");
  const [confirmation, setConfirmation] = useState<RotationRecipients>();
  const reviewRecipients = () => perform(rotationRecipients, "", setConfirmation);
  const changeRecoveryKey: NonNullable<ComponentProps<"input">["onChange"]> = (e) =>
    setRecoveryKey(e.target.value);
  const replacement = useRecoveryReplacement(busy);
  const { nextRecoveryKey, confirmed, cancel } = replacement;
  const clearInputs = () => {
    setRecoveryKey("");
    cancel();
  };
  const rotations = bundle?.vaults
    .filter((vault) => vault.kind === "notes")
    .map((vault) => ({
      id: vault.id,
      submit: () => {
        if (!confirmed) return;
        setConfirmation(undefined);
        const recovery = nextRecoveryKey ? { recoveryKey, nextRecoveryKey } : recoveryKey;
        return perform(
          () => rotate(vault.id, recovery, confirmation),
          nextRecoveryKey ? "復旧キーを再発行し、鍵を更新しました" : "鍵を更新しました",
          clearInputs,
        );
      },
    }));
  return {
    rotations,
    recoveryKey,
    changeRecoveryKey,
    cloudAccount,
    confirmation,
    reviewRecipients,
    replacement,
    disabled:
      (cloudAccount && !confirmation) ||
      (!!confirmation?.migration && !nextRecoveryKey) ||
      !confirmed,
    recoveryVersion: bundle?.passkeyAccess?.recoveryVersion ?? 1,
  };
}
export function RotationSettings({
  busy,
  perform,
}: Pick<ReturnType<typeof useAsyncAction>, "busy" | "perform">) {
  const {
    recoveryKey,
    changeRecoveryKey,
    rotations,
    cloudAccount,
    confirmation,
    reviewRecipients,
    replacement,
    disabled,
    recoveryVersion,
  } = useRotationSettingsModel({ busy, perform });
  return (
    <>
      <SectionHeading first>個人保管庫の鍵を更新</SectionHeading>
      <p>新しい鍵で再暗号化します。変更履歴のために過去の鍵は保持します。</p>
      {import.meta.env.DEV && (
        <p>
          現在の復旧キーは第{recoveryVersion}
          世代です。予備のパスキーは更新後に登録し直してください。
        </p>
      )}
      <RecoveryKeyField value={recoveryKey} onChange={changeRecoveryKey} disabled={busy} />
      {import.meta.env.DEV && <RecoveryReplacement {...replacement} />}
      {cloudAccount && !confirmation && (
        <Button label="配布先を確認" busy={busy} onClick={reviewRecipients} />
      )}
      {confirmation?.migration && (
        <p>
          新しい端末鍵へ移行します。個人利用の単一端末が対象です。バックアップを保存し、復旧キーを再発行してください。完了を確認するまで旧復旧キーも保管してください。
        </p>
      )}
      {confirmation && (
        <>
          <p>次の端末に新しい保管庫の鍵を配布します。</p>
          <ul className={styles.recipientList}>
            {confirmation.recipients.map(({ id, keyFingerprint }) => (
              <li key={id}>
                {id === confirmation.deviceId && "この端末 · "}
                {formatVerificationCode(keyFingerprint)}
              </li>
            ))}
          </ul>
        </>
      )}
      <div className={surface.actions}>
        {rotations?.map(({ id, submit }) => (
          <Button
            key={id}
            label={replacement.nextRecoveryKey ? "復旧キーを再発行して鍵を更新" : "メモの鍵を更新"}
            disabled={disabled}
            busy={busy}
            onClick={submit}
          />
        ))}
      </div>
    </>
  );
}

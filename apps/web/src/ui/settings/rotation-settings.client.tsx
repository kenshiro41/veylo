import { type ComponentProps, useState } from "react";
import {
  exchangeMigration,
  type RotationRecipients,
} from "@/application/devices/device-rotation.client";
import {
  activeStore,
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
import { PQ_REVIEW, requireValue, formatVerificationCode } from "@veylo/shared";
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
          ? "今後のデータを保護するため、個人保管庫の鍵を更新できます。"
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
        更新後は古い復旧キーで保管庫を開けません。過去のバックアップには当時の復旧キーが必要です。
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
      {PQ_REVIEW && cloudAccount && !confirmation && (
        <MigrationCodes busy={busy} perform={perform} />
      )}
      <RecoveryKeyField value={recoveryKey} onChange={changeRecoveryKey} disabled={busy} />
      {(import.meta.env.DEV || PQ_REVIEW) && <RecoveryReplacement {...replacement} />}
      {cloudAccount && !confirmation && (
        <Button label="配布先を確認" busy={busy} onClick={reviewRecipients} />
      )}
      {confirmation?.migration && (
        <p>
          新しい端末鍵へ移行します。バックアップを保存し、復旧キーを再発行してください。完了を確認するまで旧復旧キーも保管してください。
        </p>
      )}
      {confirmation?.migrationWorkspaces && (
        <p>
          所有する共有先 {confirmation.migrationWorkspaces.length}{" "}
          件の書き込みと招待を停止します。全員の端末移行後に各共有先で再照合し、共有鍵を配布してください。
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
            label={
              replacement.nextRecoveryKey ? "復旧キーを再発行して鍵を更新" : "個人保管庫の鍵を更新"
            }
            disabled={disabled}
            busy={busy}
            onClick={submit}
          />
        ))}
      </div>
    </>
  );
}

function useMigrationCodes({
  perform,
}: Pick<ReturnType<typeof useAsyncAction>, "busy" | "perform">) {
  const [code, setCode] = useState("");
  const [output, setOutput] = useState("");
  const run = (mode: Parameters<typeof exchangeMigration>[1]) =>
    perform(
      () => exchangeMigration(requireValue(activeStore()), mode, code),
      mode === "collect" ? "返信を確認しました" : "",
      (result) => {
        setOutput(result);
        setCode("");
      },
    );
  const start = () => run("start");
  const collect = () => run("collect");
  const reply = () => run("reply");
  const change: NonNullable<ComponentProps<"textarea">["onChange"]> = (e) =>
    setCode(e.target.value);
  return { code, output, start, reply, collect, change };
}
const select: NonNullable<ComponentProps<"textarea">["onFocus"]> = (e) => e.target.select();
function MigrationCodes(props: Pick<ReturnType<typeof useAsyncAction>, "busy" | "perform">) {
  const { busy } = props;
  const { code, output, start, reply, collect, change } = useMigrationCodes(props);
  return (
    <details>
      <summary>複数端末の鍵を移行</summary>
      <p>
        同期後、開始端末で作ったコードを照合済みの各端末に直接渡してください。開始端末で全台の返信を30分以内に読み取ります。返信端末同士も照合済みなら、互いの返信を読み取ってください。
      </p>
      <p>
        「アカウントと端末」で最終認証を確認できます。長く使っていない承認済み端末も、未送信の編集を残したまま再接続し、同期後に返信してください。失効済みの端末は対象外です。
      </p>
      <Button label="開始コードを作成" busy={busy} onClick={start} />
      <textarea
        aria-label="受け取った移行コード"
        maxLength={12000}
        value={code}
        onChange={change}
      />
      <Button label="開始コードから返信を作成" busy={busy} disabled={!code} onClick={reply} />
      <Button label="返信コードを読み取る" busy={busy} disabled={!code} onClick={collect} />
      {output && <textarea aria-label="渡す移行コード" readOnly value={output} onFocus={select} />}
    </details>
  );
}

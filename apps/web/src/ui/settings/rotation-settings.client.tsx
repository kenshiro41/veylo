import { type ComponentProps, useState } from "react";
import { type RotationRecipients } from "@/application/devices/device-rotation.client";
import {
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
import { Field } from "@/ui/primitives/field.client";
import { SectionHeading } from "@/ui/primitives/section-heading.client";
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
    )
      return revocationRotation;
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

function useRotationSettingsModel({
  busy,
  perform,
}: Pick<ReturnType<typeof useAsyncAction>, "busy" | "perform">) {
  const bundle = useVault((state) => state.bundle);
  const cloudAccount = useVault(isCloudAccount);
  const [recoveryKey, setRecoveryKey] = useState("");
  const [confirmation, setConfirmation] = useState<RotationRecipients>();
  const reviewRecipients = () => perform(rotationRecipients, "", setConfirmation);
  const handleChange6: NonNullable<ComponentProps<"input">["onChange"]> = (e) =>
    setRecoveryKey(e.target.value);
  const clearInputs = () => {
    setRecoveryKey("");
  };
  const rotations = bundle?.vaults
    .filter((vault) => vault.kind === "notes")
    .map((vault) => ({
      id: vault.id,
      submit: () => {
        setConfirmation(undefined);
        return perform(
          () => rotate(vault.id, recoveryKey, confirmation),
          "鍵を更新しました",
          clearInputs,
        );
      },
    }));
  return {
    rotations,
    recoveryKey,
    handleChange6,
    bundle,
    cloudAccount,
    confirmation,
    reviewRecipients,
    perform,
    setRecoveryKey,
    busy,
  };
}
export function RotationSettings({
  busy,
  perform,
}: Pick<ReturnType<typeof useAsyncAction>, "busy" | "perform">) {
  const { recoveryKey, handleChange6, rotations, cloudAccount, confirmation, reviewRecipients } =
    useRotationSettingsModel({ busy, perform });
  return (
    <>
      <SectionHeading first>個人保管庫の鍵をローテーション</SectionHeading>
      <p>新しい鍵で再暗号化します。変更履歴のために過去の鍵は保持します。</p>
      <Field label="復旧キー">
        <input type="password" value={recoveryKey} onChange={handleChange6} />
      </Field>
      {cloudAccount && !confirmation && (
        <Button label="配布先を確認" busy={busy} onClick={reviewRecipients} />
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
            label="メモの鍵を更新"
            disabled={cloudAccount && !confirmation}
            busy={busy}
            onClick={submit}
          />
        ))}
      </div>
    </>
  );
}

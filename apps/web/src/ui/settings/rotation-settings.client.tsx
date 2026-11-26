import { Button } from "@astryxdesign/core/Button";
import { type ComponentProps, useState } from "react";
import {
  type RotationRecipients,
  rotationRecipients,
} from "@/application/devices/device-rotation.client";
import { rotate, switchWorkspace, useVault } from "@/application/vault.client";
import { Field, Modal } from "@/ui/components.client";
import { useAsyncAction } from "@/ui/hooks/use-async-action";
import { type Panel } from "@/ui/panel";
import { formatVerificationCode } from "@veylo/shared";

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
    <div className="settings-banner">
      <div>
        <h3>{needsPersonalRotation ? "端末を失効しました" : "個人保管庫の鍵を更新しました"}</h3>
        <p>
          {needsPersonalRotation
            ? "今後のメモを保護するため、個人保管庫の鍵を更新できます。"
            : "所有するワークスペースの鍵も更新できます。"}
        </p>
      </div>
      <Button size="sm" label="鍵の更新を確認" onClick={onReview} />
    </div>
  );
}

export function RevocationRotationPanel({
  close,
  open,
}: {
  close: () => void;
  open: (panel: Panel) => void;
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
    <Modal title="端末失効後の鍵更新" close={close}>
      {needsPersonalRotation ? (
        <RotationSettings {...action} />
      ) : (
        <>
          <h3 className="settings-heading">所有するワークスペースの鍵を更新</h3>
          {rows.length ? (
            <>
              <p>
                ワークスペースを選び、「全員への共有を停止して鍵を更新」を実行してください。
                メンバーと未使用の招待は失効します。必要なメンバーは新しいリンクで再招待してください。
              </p>
              <div className="modal-actions">
                {rows.map(({ id, name, select }) => (
                  <Button key={id} label={name} isDisabled={action.busy} onClick={select} />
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
  const [password, setPassword] = useState("");
  const [recoveryKey, setRecoveryKey] = useState("");
  const [confirmation, setConfirmation] = useState<RotationRecipients>();
  const reviewRecipients = () => perform(rotationRecipients, "", setConfirmation);
  const handleChange5: NonNullable<ComponentProps<"input">["onChange"]> = (e) =>
    setPassword(e.target.value);
  const handleChange6: NonNullable<ComponentProps<"input">["onChange"]> = (e) =>
    setRecoveryKey(e.target.value);
  const clearInputs = () => {
    setPassword("");
    setRecoveryKey("");
  };
  const rotations = bundle?.vaults
    .filter((vault) => vault.kind === "notes")
    .map((vault) => ({
      id: vault.id,
      submit: () => {
        setConfirmation(undefined);
        return perform(
          () => rotate(vault.id, password, recoveryKey, confirmation),
          "鍵を更新しました",
          clearInputs,
        );
      },
    }));
  return {
    rotations,
    password,
    handleChange5: handleChange5,
    recoveryKey,
    handleChange6: handleChange6,
    bundle,
    confirmation,
    reviewRecipients,
    perform,
    setPassword,
    setRecoveryKey,
    busy,
  };
}
export function RotationSettings({
  busy,
  perform,
}: Pick<ReturnType<typeof useAsyncAction>, "busy" | "perform">) {
  const {
    password,
    handleChange5,
    recoveryKey,
    handleChange6,
    rotations,
    bundle,
    confirmation,
    reviewRecipients,
  } = useRotationSettingsModel({ busy, perform });
  return (
    <>
      <h3 className="settings-heading">個人保管庫の鍵をローテーション</h3>
      <p>新しい鍵で再暗号化します。変更履歴のために過去の鍵は保持します。</p>
      {!bundle?.passkeyAccess && (
        <Field label="マスターパスワード">
          <input type="password" value={password} onChange={handleChange5} />
        </Field>
      )}
      <Field label="復旧キー">
        <input type="password" value={recoveryKey} onChange={handleChange6} />
      </Field>
      {bundle?.passkeyAccess && !confirmation && (
        <Button label="配布先を確認" isLoading={busy} onClick={reviewRecipients} />
      )}
      {confirmation && (
        <>
          <p>次の端末に新しい保管庫の鍵を配布します。</p>
          <ul>
            {confirmation.recipients.map(({ id, keyFingerprint }) => (
              <li key={id}>
                {id === confirmation.deviceId && "この端末 · "}
                {formatVerificationCode(keyFingerprint)}
              </li>
            ))}
          </ul>
        </>
      )}
      <div className="modal-actions">
        {rotations?.map(({ id, submit }) => (
          <Button
            key={id}
            label="メモの鍵を更新"
            isDisabled={Boolean(bundle?.passkeyAccess && !confirmation)}
            isLoading={busy}
            onClick={submit}
          />
        ))}
      </div>
    </>
  );
}

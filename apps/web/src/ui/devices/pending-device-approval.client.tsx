import { type ChangeEvent, type SubmitEvent, useState } from "react";
import { deviceApprovalHashPrefix } from "@/application/app-link.client";
import { formatApprovalRequest } from "@/application/devices/device-trust.client";
import {
  checkApproval,
  confirmDeviceApproval,
  recoverDevice,
  renewDeviceApproval,
  useVault,
} from "@/application/vault.client";
import { OobApprovalRequest } from "@/ui/devices/oob-approval-request.client";
import { useAsyncAction } from "@/ui/hooks/use-async-action";
import { useOnlineStatus } from "@/ui/hooks/use-online-status";
import { Button } from "@/ui/primitives/button.client";
import { Disclosure } from "@/ui/primitives/disclosure.client";
import { Field } from "@/ui/primitives/field.client";
import { Notice } from "@/ui/primitives/notice.client";
import { RecoveryKeyField } from "@/ui/recovery-key-field.client";
import { MAX_PAIRING_LENGTH } from "@veylo/shared";
import deviceStyles from "@/ui/devices/devices.module.css";
import styles from "@/ui/primitives/surface.module.css";

function usePendingDeviceApproval() {
  const request = useVault((state) => state.approvalRequest);
  const [confirmation, setConfirmation] = useState("");
  const { busy, message, perform } = useAsyncAction();
  const token = request && request.method !== "oob" ? formatApprovalRequest(request) : "";
  const copy = () =>
    perform(
      () => navigator.clipboard.writeText(`${location.origin}/${deviceApprovalHashPrefix}${token}`),
      "承認リンクをコピーしました",
    );
  const renew = () => perform(renewDeviceApproval, "", () => setConfirmation(""));
  const submit = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    return perform(() => confirmDeviceApproval(confirmation));
  };
  const changeConfirmation = (event: ChangeEvent<HTMLTextAreaElement>) =>
    setConfirmation(event.target.value);
  return { confirmation, changeConfirmation, token, busy, message, copy, renew, submit };
}

function ManualDeviceApproval() {
  const { confirmation, changeConfirmation, token, busy, message, copy, renew, submit } =
    usePendingDeviceApproval();
  return (
    <>
      <p>承認済みの端末で承認リンクを開き、表示された承認確認情報をこの端末に入力してください。</p>
      <Button label="承認リンクをコピー" onClick={copy} busy={busy} disabled={!token} />
      {message && <Notice variant="success">{message}</Notice>}
      <Disclosure summary="リンクを開けない場合">
        <Field label="承認リクエスト">
          <textarea readOnly value={token} rows={3} />
        </Field>
      </Disclosure>
      <form onSubmit={submit}>
        <Field label="承認確認情報">
          <textarea
            required
            rows={3}
            maxLength={MAX_PAIRING_LENGTH}
            autoComplete="off"
            spellCheck={false}
            value={confirmation}
            onChange={changeConfirmation}
          />
        </Field>
        <div className={styles.actions}>
          <Button
            label="確認して解除"
            type="submit"
            variant="primary"
            busy={busy}
            disabled={!token}
          />
          <Button label="承認リンクを作り直す" onClick={renew} busy={busy} disabled={!token} />
        </div>
      </form>
    </>
  );
}

function SwitchToManualApproval() {
  const { busy, renew } = usePendingDeviceApproval();
  return <Button label="手動の承認情報に切り替える" busy={busy} onClick={renew} />;
}

export function PendingDeviceApproval() {
  const session = useVault((state) => state.session);
  const request = useVault((state) => state.approvalRequest);
  return (
    <>
      <OobApprovalRequest />
      <Disclosure summary="手動で承認する">
        {request?.method === "oob" ? <SwitchToManualApproval /> : <ManualDeviceApproval />}
      </Disclosure>
      {session?.hasRecoveryKey && !session.approved && <PendingDeviceRecovery />}
      <ApprovalStatusCheck />
    </>
  );
}

function useApprovalStatusCheck() {
  const { busy, perform } = useAsyncAction();
  const online = useOnlineStatus();
  return { busy, online, check: () => perform(checkApproval) };
}

function ApprovalStatusCheck() {
  const { busy, online, check } = useApprovalStatusCheck();
  return (
    <Disclosure summary="承認が反映されない場合">
      <Button label="承認状態を確認" busy={busy} disabled={!online} onClick={check} />
    </Disclosure>
  );
}

function usePendingDeviceRecovery() {
  const [recoveryKey, setRecoveryKey] = useState("");
  const [revokeOthers, setRevokeOthers] = useState(true);
  const { busy, perform } = useAsyncAction();
  const online = useOnlineStatus();
  const submit = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!navigator.onLine) return;
    return perform(
      () => recoverDevice(recoveryKey, revokeOthers),
      "",
      () => setRecoveryKey(""),
    );
  };
  const changeRecoveryKey = (event: ChangeEvent<HTMLInputElement>) =>
    setRecoveryKey(event.target.value);
  const changeRevokeOthers = (event: ChangeEvent<HTMLInputElement>) =>
    setRevokeOthers(event.target.checked);
  return { recoveryKey, changeRecoveryKey, revokeOthers, changeRevokeOthers, busy, online, submit };
}

function PendingDeviceRecovery() {
  const { recoveryKey, changeRecoveryKey, revokeOthers, changeRevokeOthers, busy, online, submit } =
    usePendingDeviceRecovery();
  return (
    <Disclosure summary="承認済み端末が使えない場合">
      <p>
        承認済みの端末を使えない場合は、同じアカウントのパスキーと復旧キーでこの端末を承認できます。
      </p>
      {!online && <Notice>この端末を復旧するにはインターネット接続が必要です。</Notice>}
      <form onSubmit={submit}>
        <RecoveryKeyField
          required
          value={recoveryKey}
          onChange={changeRecoveryKey}
          disabled={busy}
        />
        <label className={deviceStyles.checkbox}>
          <input
            type="checkbox"
            checked={revokeOthers}
            onChange={changeRevokeOthers}
            disabled={busy}
          />
          他の端末をすべて失効させる
        </label>
        <Button
          label="復旧キーでこの端末を承認"
          type="submit"
          variant="primary"
          busy={busy}
          disabled={!online}
        />
      </form>
    </Disclosure>
  );
}

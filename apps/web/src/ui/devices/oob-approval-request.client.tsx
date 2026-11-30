import { useSelector } from "@tanstack/react-store";
import qrcode from "qrcode-generator";
import { formatOobApprovalPayload } from "@/application/devices/device-approval-payload.client";
import { runtime } from "@/application/vault-runtime.client";
import {
  confirmDeviceApproval,
  renewDeviceApproval,
  startOobApproval,
  useVault,
} from "@/application/vault.client";
import { useAsyncAction } from "@/ui/hooks/use-async-action";
import { Button } from "@/ui/primitives/button.client";
import { Notice } from "@/ui/primitives/notice.client";
import { type OobApprovalPayload } from "@veylo/shared";

function qrImage(payload: OobApprovalPayload) {
  const code = qrcode(0, "M");
  code.addData(formatOobApprovalPayload(location.origin, payload), "Byte");
  code.make();
  return code.createDataURL(5, 20);
}

function useOobRequest() {
  const payload = useSelector(runtime.oobApprovalOwner.store, (value) => value?.payload);
  const request = useVault((state) => state.approvalRequest);
  const { busy, message, perform } = useAsyncAction();
  const active =
    payload?.requestId === request?.nonce && request?.method === "oob" ? payload : undefined;
  const start = () => perform(startOobApproval);
  const confirm = () => perform(() => confirmDeviceApproval(""));
  const cancel = () => perform(renewDeviceApproval);
  const copyLink = () =>
    perform(async () => {
      const current = runtime.oobApproval;
      if (!current || current.payload.requestId !== request?.nonce)
        throw new Error("承認リクエストの有効期限が切れました");
      const url = formatOobApprovalPayload(location.origin, current.payload);
      await navigator.clipboard.writeText(url);
    }, "承認リンクをコピーしました");
  return { active, busy, message, start, confirm, cancel, copyLink };
}

export function OobApprovalRequest() {
  const { active, busy, message, start, confirm, cancel, copyLink } = useOobRequest();
  return (
    <>
      {active ? (
        <>
          <p>承認済み端末の端末管理からQRコードを読み取って承認してください。</p>
          <Button label="承認リンクをコピー" onClick={copyLink} busy={busy} />
          <img src={qrImage(active)} alt="新しい端末の承認QRコード" width={260} height={260} />
          <Button label="承認を確認して解除" variant="primary" busy={busy} onClick={confirm} />
        </>
      ) : (
        <Notice>承認済み端末でQRコードを読み取ってこの端末を承認できます。</Notice>
      )}
      {message && <Notice variant="success">{message}</Notice>}
      <Button
        label={active ? "QRコードを作り直す" : "承認QRコードを表示"}
        busy={busy}
        onClick={start}
      />
      <Button label="手動の承認情報に切り替える" busy={busy} onClick={cancel} />
    </>
  );
}

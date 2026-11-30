import qrcode from "qrcode-generator";
import { useEffect, useState } from "react";
import { formatOobApprovalPayload } from "@/application/devices/device-approval-payload.client";
import {
  confirmDeviceApproval,
  renewDeviceApproval,
  startOobApproval,
  useVault,
} from "@/application/vault.client";
import { useAsyncAction } from "@/ui/hooks/use-async-action";
import { Button } from "@/ui/primitives/button.client";
import { Notice } from "@/ui/primitives/notice.client";
import { approvalLifetimeMs, type OobApprovalPayload } from "@veylo/shared";

function qrImage(payload: OobApprovalPayload) {
  const code = qrcode(0, "M");
  code.addData(formatOobApprovalPayload(location.origin, payload), "Byte");
  code.make();
  return code.createDataURL(5, 20);
}

function useOobRequest() {
  const [payload, setPayload] = useState<OobApprovalPayload>();
  const request = useVault((state) => state.approvalRequest);
  const { busy, perform } = useAsyncAction();
  useEffect(() => {
    if (!payload) return;
    const clear = () => setPayload(undefined);
    const timer = setTimeout(clear, approvalLifetimeMs);
    window.addEventListener("veylo:locked", clear);
    return () => {
      clearTimeout(timer);
      window.removeEventListener("veylo:locked", clear);
    };
  }, [payload]);
  const active =
    payload?.requestId === request?.nonce && request?.method === "oob" ? payload : undefined;
  const start = () =>
    perform(
      async () => {
        setPayload(undefined);
        return startOobApproval();
      },
      "",
      setPayload,
    );
  const confirm = () => perform(() => confirmDeviceApproval(""));
  const cancel = () => perform(renewDeviceApproval, "", () => setPayload(undefined));
  const copyLink = () => perform(async () => {
    if (active) await navigator.clipboard.writeText(formatOobApprovalPayload(location.origin, active));
  }, "承認リンクをコピーしました");
  return { active, busy, start, confirm, cancel, copyLink };
}

export function OobApprovalRequest() {
  const { active, busy, start, confirm, cancel, copyLink } = useOobRequest();
  return (
    <>
      {active ? (
        <>
          <p>承認済み端末の端末管理からQRコードを読み取って承認してください。</p>
          <Button label="カメラを使えない場合：承認リンクをコピー" onClick={copyLink} busy={busy} />
          <img src={qrImage(active)} alt="新しい端末の承認QRコード" width={260} height={260} />
          <Button label="承認を確認して解除" variant="primary" busy={busy} onClick={confirm} />
        </>
      ) : (
        <Notice>承認済み端末でQRコードを読み取ってこの端末を承認できます。</Notice>
      )}
      <Button
        label={active ? "QRコードを作り直す" : "承認QRコードを表示"}
        busy={busy}
        onClick={start}
      />
      <Button label="手動の承認情報に切り替える" busy={busy} onClick={cancel} />
    </>
  );
}

import { useSelector } from "@tanstack/react-store";
import { useEffect, useRef, useState } from "react";
import { formatOobApprovalPayload } from "@/application/devices/device-approval-payload.client";
import { runtime } from "@/application/vault-runtime.client";
import {
  confirmDeviceApproval,
  report,
  startOobApproval,
  useVault,
} from "@/application/vault.client";
import { useAsyncAction } from "@/ui/hooks/use-async-action";
import { useOnlineStatus } from "@/ui/hooks/use-online-status";
import { Button } from "@/ui/primitives/button.client";
import { Disclosure } from "@/ui/primitives/disclosure.client";
import { Notice } from "@/ui/primitives/notice.client";
import { type OobApprovalPayload } from "@veylo/shared";

function ApprovalQrImage({ payload }: { payload: OobApprovalPayload }) {
  const [src, setSrc] = useState<string | null>();
  useEffect(() => {
    let active = true;
    import("@/application/qr-code.client")
      .then(({ createQrCodeDataUrl }) => {
        if (active) setSrc(createQrCodeDataUrl(formatOobApprovalPayload(location.origin, payload)));
        return;
      })
      .catch(() => {
        if (active) setSrc(null);
      });
    return () => {
      active = false;
    };
  }, [payload]);
  if (src === null) {
    return (
      <Notice variant="error">QRコードを表示できませんでした。承認リンクを使用できます。</Notice>
    );
  }
  if (!src) return null;
  return <img src={src} alt="新しい端末の承認QRコード" width={260} height={260} />;
}

function useOobRequest() {
  const payload = useSelector(runtime.oobApprovalOwner.store, (value) => value?.payload);
  const request = useVault((state) => state.approvalRequest);
  const canStartAutomatically = useVault(({ approvalRequest }) =>
    Boolean(approvalRequest && approvalRequest.method !== "oob" && !approvalRequest.manualSelected),
  );

  const approved = useVault((state) => state.session?.approved);
  const pendingDevice = useVault((state) =>
    state.session?.approved === false ? state.session.deviceId : undefined,
  );
  const online = useOnlineStatus();
  const attempted = useRef<string | undefined>(undefined);
  const { busy, message, perform } = useAsyncAction();
  const active =
    payload?.requestId === request?.nonce && request?.method === "oob" ? payload : undefined;
  const needsRequest = online && canStartAutomatically;
  useEffect(() => {
    if (!pendingDevice || !needsRequest || attempted.current === pendingDevice) return;
    attempted.current = pendingDevice;
    perform(() => startOobApproval(true)).catch(report);
  }, [pendingDevice, needsRequest, perform]);
  const start = () => perform(() => startOobApproval());
  const confirm = () => perform(() => confirmDeviceApproval(""));
  const copyLink = () =>
    perform(async () => {
      const current = runtime.oobApproval;
      if (!current || current.payload.requestId !== request?.nonce) {
        throw new Error("承認リクエストの有効期限が切れました");
      }
      const url = formatOobApprovalPayload(location.origin, current.payload);
      await navigator.clipboard.writeText(url);
    }, "承認リンクをコピーしました");
  return {
    request,
    active,
    approved,
    online,
    busy,
    message,
    start,
    confirm,
    copyLink,
  };
}

export function OobApprovalRequest() {
  const { request, active, approved, online, busy, message, start, confirm, copyLink } =
    useOobRequest();
  if (!online) return <Notice>この端末を承認するにはインターネット接続が必要です。</Notice>;
  if (!active && request?.method === "oob") {
    return (
      <>
        {!busy && (
          <Notice>
            QRコードを表示したタブで承認を続けてください。そのタブを使えない場合は、ここで作り直せます。
            作り直すと前のQRコードと承認リンクは無効になります。
          </Notice>
        )}
        <Button label="QRコードを作り直す" busy={busy} onClick={start} />
      </>
    );
  }
  if (!active) return <Button label="承認QRコードを表示" busy={busy} onClick={start} />;
  if (approved) {
    return <Button label="パスキーで開く" variant="primary" busy={busy} onClick={confirm} />;
  }
  return (
    <>
      <p>承認済み端末の端末管理からQRコードを読み取って承認してください。</p>
      <ApprovalQrImage key={active.requestId} payload={active} />
      <Disclosure summary="QRコードを読み取れない場合">
        <p>承認リンクは信頼できる共有方法で、承認済みの端末にだけ渡してください。</p>
        <Button label="承認リンクをコピー" onClick={copyLink} busy={busy} />
        {message && <Notice variant="success">{message}</Notice>}
      </Disclosure>
      <Disclosure summary="QRコードの有効期限が切れた場合">
        <Button label="QRコードを作り直す" onClick={start} busy={busy} />
      </Disclosure>
    </>
  );
}

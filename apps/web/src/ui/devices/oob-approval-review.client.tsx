import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import {
  approveDevice,
  listDevicesAndRememberRevocations,
  useVault,
} from "@/application/vault.client";
import { useAsyncAction } from "@/ui/hooks/use-async-action";
import { Button } from "@/ui/primitives/button.client";
import { Modal } from "@/ui/vault-dialog.client";
import { Notice } from "@/ui/primitives/notice.client";
import { queryKeys } from "@/ui/query-client";
import { api } from "@veylo/api-client";
import { type Device, type OobApprovalPayload } from "@veylo/shared";

function useApprovalTarget(requestId: string, userId: string | undefined) {
  const [target, setTarget] = useState<Device | null>();
  useEffect(() => {
    if (!userId) return;
    const owner = new AbortController();
    const load = async () => {
      const { request } = await api.v1.devices.approval.read(requestId);
      if (request.userId !== userId) throw new Error("別のアカウントの承認リクエストです");
      const devices = await listDevicesAndRememberRevocations(userId, owner.signal);
      const device = devices.find(
        (row) =>
          row.id === request.targetDeviceId &&
          (row.status === "pending" || row.status === "approved"),
      );
      if (!owner.signal.aborted) setTarget(device ?? null);
    };
    load().catch(() => {
      if (!owner.signal.aborted) setTarget(null);
    });
    return () => owner.abort();
  }, [requestId, userId]);
  return target;
}

function useApprovalReview(payload: OobApprovalPayload) {
  const userId = useVault((state) => state.session?.userId);
  const target = useApprovalTarget(payload.requestId, userId);
  const queryClient = useQueryClient();
  const { busy, message, perform } = useAsyncAction();
  const approve = () =>
    perform(async () => {
      if (!target) return;
      await approveDevice(target, payload);
      await queryClient.invalidateQueries({ queryKey: queryKeys.devicesRoot });
    }, "端末を承認しました。新しい端末で確認してください。");
  return { target, busy, message, approve };
}

export function OobApprovalReview({
  payload,
  close,
}: {
  payload: OobApprovalPayload;
  close: () => void;
}) {
  const { target, busy, message, approve } = useApprovalReview(payload);
  if (message) return <Notice variant="success">{message}</Notice>;
  return (
    <>
      {target ? (
        <p>
          <strong>{target.name}</strong>{" "}
          を承認しますか？新しい端末から直接受け取った承認情報であることを確認してください。
        </p>
      ) : (
        <Notice>
          {target === null
            ? "承認対象の端末が見つかりません。リクエストを作り直してください。"
            : "承認対象の端末を確認しています…"}
        </Notice>
      )}
      <Button
        label="この端末を承認"
        variant="primary"
        disabled={!target}
        busy={busy}
        onClick={approve}
      />
      <Button label="閉じる" onClick={close} />
    </>
  );
}

export function OobApprovalLinkDialog({ payload, close }: { payload: OobApprovalPayload; close: () => void }) {
  return <Modal title="新しい端末の承認" close={close}><OobApprovalReview payload={payload} close={close} /></Modal>;
}

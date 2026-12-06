import { useQueryClient } from "@tanstack/react-query";
import { useSelector } from "@tanstack/react-store";
import { useEffect, useState } from "react";
import { incomingApproval } from "@/application/devices/approval-secret.client";
import {
  approveDevice,
  listDevicesAndRememberRevocations,
  useVault,
} from "@/application/vault.client";
import { useAsyncAction } from "@/ui/hooks/use-async-action";
import { Button } from "@/ui/primitives/button.client";
import { Notice } from "@/ui/primitives/notice.client";
import { queryKeys } from "@/ui/query-client";
import { Modal } from "@/ui/vault-dialog.client";
import { api } from "@veylo/api-client";
import { verifyApprovalRequestMac } from "@veylo/crypto";
import { type Device } from "@veylo/shared";

function useApprovalTarget(requestId: string, userId: string | undefined) {
  const [target, setTarget] = useState<Device | null>();
  useEffect(() => {
    if (!userId) return;
    const owner = new AbortController();
    const load = async () => {
      const { request, requestMac } = await api.v1.devices.approval.read(requestId);
      const active = incomingApproval.current();
      if (
        active?.payload.requestId !== requestId ||
        request.requestId !== requestId ||
        !(await verifyApprovalRequestMac(active.payload.secret, request, requestMac))
      ) {
        throw new Error("承認情報を照合できません");
      }
      owner.signal.throwIfAborted();
      if (incomingApproval.current() !== active) return;
      incomingApproval.limit(
        requestId,
        performance.now() + Math.max(0, request.expiresAt - Date.now()),
      );
      if (request.issuedAt > Date.now() || request.userId !== userId) {
        throw new Error("別のアカウントの承認リクエストです");
      }
      const devices = await listDevicesAndRememberRevocations(userId, owner.signal);
      const device = devices.find(
        (row) =>
          row.id === request.targetDeviceId &&
          (row.status === "pending" || row.status === "approved"),
      );
      if (!owner.signal.aborted) setTarget(device ?? null);
    };
    load().catch(() => {
      if (!owner.signal.aborted) {
        incomingApproval.clear(requestId);
        setTarget(null);
      }
    });
    return () => owner.abort();
  }, [requestId, userId]);
  return target;
}

function useApprovalReview(requestId: string) {
  const userId = useVault((state) => state.session?.userId);
  const target = useApprovalTarget(requestId, userId);
  const active = useSelector(
    incomingApproval.store,
    (value) => value?.payload.requestId === requestId,
  );
  const queryClient = useQueryClient();
  const { busy, message, perform } = useAsyncAction();
  const approve = () =>
    perform(async () => {
      const current = incomingApproval.current();
      if (!target || current?.payload.requestId !== requestId) {
        throw new Error("承認リクエストの有効期限が切れました");
      }
      await approveDevice(target, current.payload);
      incomingApproval.clear(requestId);
      await queryClient.invalidateQueries({ queryKey: queryKeys.devicesRoot });
    }, "端末を承認しました。新しい端末で確認してください。");
  return { target, active, busy, message, approve };
}

export function OobApprovalReview({ requestId, close }: { requestId: string; close: () => void }) {
  const { target, active, busy, message, approve } = useApprovalReview(requestId);
  if (message) return <Notice variant="success">{message}</Notice>;
  if (!active) return <Notice>承認リクエストの有効期限が切れました。作り直してください。</Notice>;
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

export function OobApprovalLinkDialog({
  requestId,
  close,
}: {
  requestId: string;
  close: () => void;
}) {
  return (
    <Modal title="新しい端末の承認" close={close}>
      <OobApprovalReview requestId={requestId} close={close} />
    </Modal>
  );
}

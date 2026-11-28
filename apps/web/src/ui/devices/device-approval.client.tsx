import { useQuery, useQueryClient } from "@tanstack/react-query";
import { type ChangeEvent, type SubmitEvent, useState } from "react";
import { parseApprovalRequest } from "@/application/devices/device-trust.client";
import {
  approveDevice,
  devicePairingCode,
  listDevicesAndRememberRevocations,
  pinPeerDevice,
  report,
  rejectDevice,
  useVault,
} from "@/application/vault.client";
import { useAsyncAction } from "@/ui/hooks/use-async-action";
import { Button } from "@/ui/primitives/button.client";
import { Field } from "@/ui/primitives/field.client";
import { Icon } from "@/ui/primitives/icon";
import { queryKeys } from "@/ui/query-client";
import { Modal } from "@/ui/vault-dialog.client";
import { type Device } from "@veylo/shared";
import deviceStyles from "@/ui/devices/devices.module.css";
import styles from "@/ui/primitives/surface.module.css";

export { PendingDeviceApproval } from "@/ui/devices/pending-device-approval.client";

function useCopyConfirmation(confirmation: string) {
  const { busy, message, perform } = useAsyncAction();
  const copy = () => perform(() => navigator.clipboard.writeText(confirmation), "コピーしました");
  return { busy, message, copy };
}

export function DeviceApprovalConfirmation({ confirmation }: { confirmation: string }) {
  const { busy, message, copy } = useCopyConfirmation(confirmation);
  return (
    <>
      <p>この承認確認情報を、新しい端末へ直接渡してください。</p>
      <Field label="承認確認情報">
        <textarea readOnly rows={4} value={confirmation} />
      </Field>
      <Button label="承認確認情報をコピー" onClick={copy} busy={busy} />
      {message && <output className={styles.success}>{message}</output>}
    </>
  );
}

function useApproveTarget(
  target: Device,
  request: string | undefined,
  onApproved: (confirmation: string) => void,
  onRejected?: () => void,
) {
  const [input, setInput] = useState(request ?? "");
  const [rejected, setRejected] = useState(false);
  const [error, setError] = useState("");
  const queryClient = useQueryClient();
  const { busy, perform } = useAsyncAction();
  const keysEnrolled = Boolean(
    target.keyFingerprint && target.signPublicKey && target.encryptPublicKey,
  );
  const approve = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    return perform(async () => {
      setError("");
      try {
        const confirmation = await approveDevice(target, input);
        onApproved(confirmation);
        await queryClient.invalidateQueries({ queryKey: queryKeys.devicesRoot });
      } catch (cause) {
        report(cause);
        setError(useVault.getState().error);
      }
    });
  };
  const reject = () =>
    perform(async () => {
      await rejectDevice(target.id);
      setRejected(true);
      onRejected?.();
      await queryClient.invalidateQueries({ queryKey: queryKeys.devicesRoot });
    });
  const changeInput = (event: ChangeEvent<HTMLTextAreaElement>) => setInput(event.target.value);
  return { input, changeInput, rejected, error, keysEnrolled, busy, approve, reject };
}

function ApproveTarget({
  target,
  request,
  onApproved,
  onRejected,
}: {
  target: Device;
  request?: string;
  onApproved: (confirmation: string) => void;
  onRejected?: () => void;
}) {
  const { input, changeInput, rejected, error, keysEnrolled, busy, approve, reject } =
    useApproveTarget(target, request, onApproved, onRejected);
  if (rejected) return onRejected ? null : <output>端末の承認を拒否しました</output>;
  return (
    <form onSubmit={approve}>
      <p>
        <strong>{target.name}</strong>
      </p>
      {request ? (
        <p>新しい端末から直接受け取ったリンクであることを確認してください。</p>
      ) : (
        <Field label="承認リクエスト">
          <textarea required rows={3} maxLength={200} value={input} onChange={changeInput} />
        </Field>
      )}
      {!keysEnrolled && (
        <p className={styles.noticeError} role="alert">
          承認対象端末の公開鍵が登録されていません
        </p>
      )}
      {error && (
        <p className={styles.noticeError} role="alert">
          {error}
        </p>
      )}
      <div className={styles.actions}>
        <Button
          label="この端末を承認"
          type="submit"
          variant="primary"
          busy={busy}
          disabled={!keysEnrolled || !input.trim()}
        />
        {target.status === "pending" && <Button label="拒否" busy={busy} onClick={reject} />}
      </div>
    </form>
  );
}

function LinkedDeviceApproval({ id, request }: { id: string; request?: string }) {
  const userId = useVault((state) => state.session?.userId);
  const deviceId = useVault((state) => state.session?.deviceId);
  const [confirmation, setConfirmation] = useState("");
  const devicesQuery = useQuery({
    queryKey: queryKeys.deviceApproval(userId, deviceId),
    queryFn: ({ signal }) => listDevicesAndRememberRevocations(userId, signal),
    select: (devices) =>
      devices.find(
        (device) =>
          device.id === id && (device.status === "pending" || device.status === "approved"),
      ) ?? null,
  });
  if (confirmation) return <DeviceApprovalConfirmation confirmation={confirmation} />;
  if (request && parseApprovalRequest(request)?.userId !== userId)
    return (
      <p role="alert" className={styles.noticeError}>
        承認リクエストがこのアカウントと一致しません
      </p>
    );
  if (devicesQuery.isError)
    return (
      <p role="alert" className={styles.noticeError}>
        端末一覧を取得できませんでした。承認リンクを開き直してください。
      </p>
    );
  const target = devicesQuery.data;
  if (!target)
    return (
      <output>
        {target === null
          ? "このアカウントに該当する端末がありません。"
          : "承認対象の端末を確認しています…"}
      </output>
    );
  return <ApproveTarget target={target} request={request} onApproved={setConfirmation} />;
}

export function DeviceApprovalDialog({
  id,
  request,
  close,
  devices,
}: {
  id: string;
  request?: string;
  close: () => void;
  devices: () => void;
}) {
  const connected = useVault((state) => state.session?.approved && !state.approvalRequest);
  return (
    <Modal title="新しい端末の承認" close={close}>
      {!connected ? (
        <>
          <p>このアカウントの承認済み端末でログインしてください。</p>
          <Button label="端末管理を開く" onClick={devices} />
        </>
      ) : (
        <LinkedDeviceApproval id={id} request={request} />
      )}
    </Modal>
  );
}

function useDevicePairing() {
  const [peer, setPeer] = useState("");
  const [own, setOwn] = useState("");
  const { busy, message, perform } = useAsyncAction();
  const show = () => perform(devicePairingCode, "", setOwn);
  const submit = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    return perform(
      () => pinPeerDevice(peer),
      "相手の端末の公開鍵を保存しました",
      () => setPeer(""),
    );
  };
  const copy = () => perform(() => navigator.clipboard.writeText(own), "コピーしました");
  const changePeer = (event: ChangeEvent<HTMLTextAreaElement>) => setPeer(event.target.value);
  return { peer, own, busy, message, show, submit, copy, changePeer };
}

export function DevicePairing() {
  const { peer, own, busy, message, show, submit, copy, changePeer } = useDevicePairing();
  return (
    <details className={styles.disclosure}>
      <summary>別の端末と公開鍵を照合する</summary>
      <p>同じアカウントの端末を手元に用意し、両方の端末で相手の照合情報を入力してください。</p>
      <Button label="この端末の照合情報を表示" onClick={show} busy={busy} />
      {own && (
        <>
          <Field label="この端末の照合情報">
            <textarea readOnly value={own} rows={4} />
          </Field>
          <Button label="照合情報をコピー" onClick={copy} />
        </>
      )}
      <form onSubmit={submit}>
        <Field label="相手の端末の照合情報">
          <textarea required rows={4} maxLength={600} value={peer} onChange={changePeer} />
        </Field>
        <Button label="相手の端末を照合" type="submit" busy={busy} />
      </form>
      {message && <output className={styles.success}>{message}</output>}
    </details>
  );
}

export function DeviceApprovalBanner({
  pendingDevices,
  onReview,
}: {
  pendingDevices: Device[];
  onReview: () => void;
}) {
  if (!pendingDevices.length) return null;
  const count = pendingDevices.length;
  const title =
    count === 1 ? "新しい端末の承認リクエスト" : `新しい端末の承認リクエスト（${count}件）`;
  const detail =
    count === 1 ? pendingDevices[0].name : `${pendingDevices[0].name} ほか${count - 1}台`;
  return (
    <output className={deviceStyles.approvalBanner}>
      <span className={deviceStyles.icon} aria-hidden="true">
        <Icon name="shield" />
      </span>
      <div className={deviceStyles.approvalBannerBody}>
        <strong>{title}</strong>
        <small>{detail}</small>
      </div>
      <Button label="確認する" variant="primary" size="sm" onClick={onReview} />
    </output>
  );
}

function usePendingApprovalModal(pendingDevices: Device[]) {
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [rejected, setRejected] = useState(false);
  const [confirmation, setConfirmation] = useState("");
  const selected: Device | null =
    pendingDevices.find((device) => device.id === selectedId) ?? pendingDevices.at(0) ?? null;
  const selectDevice = (id: string) => {
    setSelectedId(id);
    setConfirmation("");
    setRejected(false);
  };
  const markRejected = () => setRejected(true);
  return { selected, confirmation, setConfirmation, selectDevice, rejected, markRejected };
}

function usePendingDeviceOption(id: string, onSelect: (id: string) => void) {
  return () => onSelect(id);
}

function PendingDeviceOption({
  device,
  selected,
  onSelect,
}: {
  device: Device;
  selected: boolean;
  onSelect: (id: string) => void;
}) {
  const handleSelect = usePendingDeviceOption(device.id, onSelect);
  return (
    <button
      type="button"
      aria-pressed={selected}
      className={
        selected
          ? `${deviceStyles.pendingOption} ${deviceStyles.pendingOptionActive}`
          : deviceStyles.pendingOption
      }
      onClick={handleSelect}
    >
      <strong>{device.name}</strong>
      <small>
        {device.id.slice(0, 8)} · {new Date(device.createdAt).toLocaleString("ja-JP")}
      </small>
    </button>
  );
}

export function PendingApprovalModal({
  pendingDevices,
  isLoading,
  close,
}: {
  pendingDevices: Device[];
  isLoading: boolean;
  close: () => void;
}) {
  const { selected, confirmation, setConfirmation, selectDevice, rejected, markRejected } =
    usePendingApprovalModal(pendingDevices);

  return (
    <Modal title="新しい端末の承認" close={close}>
      {rejected && !confirmation && (
        <output className={styles.success}>端末の承認を拒否しました</output>
      )}
      {confirmation ? (
        <DeviceApprovalConfirmation confirmation={confirmation} />
      ) : isLoading && !pendingDevices.length ? (
        <output>承認待ちの端末を確認しています…</output>
      ) : !selected ? (
        <output className={styles.success}>承認待ちの端末はありません。</output>
      ) : (
        <>
          {pendingDevices.length > 1 && (
            <fieldset className={deviceStyles.pendingPicker} aria-label="承認待ちの端末">
              {pendingDevices.map((device) => (
                <PendingDeviceOption
                  key={device.id}
                  device={device}
                  selected={selected.id === device.id}
                  onSelect={selectDevice}
                />
              ))}
            </fieldset>
          )}
          <ApproveTarget
            key={`${selected.id}:${selected.keyFingerprint ?? ""}`}
            target={selected}
            onApproved={setConfirmation}
            onRejected={markRejected}
          />
        </>
      )}
    </Modal>
  );
}

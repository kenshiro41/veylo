import { Button } from "@astryxdesign/core/Button";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "@veylo/api-client";
import { type Device, formatVerificationCode } from "@veylo/shared";
import { type ChangeEvent, type SubmitEvent, useState } from "react";
import {
  approveDevice,
  recoverDevice,
  rejectDevice,
  useVault,
} from "../../application/vault.client";
import { Field, Modal } from "../components.client";
import { Icon } from "../icon";
import { queryKeys } from "../query-client";
import { deviceApprovalHashPrefix } from "../../application/app-link.client";
import { useAsyncAction } from "../hooks/use-async-action";
import { PendingDeviceReview } from "./pending-device-review.client";

function usePendingDeviceApproval() {
  const id = useVault((state) => state.session?.deviceId);
  const deviceName = useVault((state) => state.session?.deviceName);
  const fingerprint = useVault((state) => state.deviceFingerprint);
  const hasRecoveryKey = useVault((state) => Boolean(state.session?.hasRecoveryKey));
  const verificationCode = fingerprint ? formatVerificationCode(fingerprint) : "";
  const [recoveryKey, setRecoveryKey] = useState("");
  const [revokeOthers, setRevokeOthers] = useState(true);
  const { busy, message, perform } = useAsyncAction();
  const copy = () =>
    perform(async () => {
      if (!id) return;
      const suffix = fingerprint ? `.${fingerprint}` : "";
      await navigator.clipboard.writeText(
        `${location.origin}/${deviceApprovalHashPrefix}${id}${suffix}`,
      );
    }, "承認リンクをコピーしました");
  const changeRecoveryKey = (e: ChangeEvent<HTMLInputElement>) => setRecoveryKey(e.target.value);
  const changeRevokeOthers = (e: ChangeEvent<HTMLInputElement>) =>
    setRevokeOthers(e.target.checked);
  const submitRecovery = (e: SubmitEvent<HTMLFormElement>) => {
    e.preventDefault();
    return perform(
      () => recoverDevice(recoveryKey, revokeOthers),
      "この端末を復旧しました",
      () => setRecoveryKey(""),
    );
  };
  return {
    id,
    deviceName,
    verificationCode,
    hasRecoveryKey,
    recoveryKey,
    revokeOthers,
    busy,
    message,
    copy,
    changeRecoveryKey,
    changeRevokeOthers,
    submitRecovery,
  };
}

export function PendingDeviceApproval() {
  const {
    id,
    deviceName,
    verificationCode,
    hasRecoveryKey,
    recoveryKey,
    revokeOthers,
    busy,
    message,
    copy,
    changeRecoveryKey,
    changeRevokeOthers,
    submitRecovery,
  } = usePendingDeviceApproval();
  return (
    <>
      <p className="notice">承認済みの端末で Veylo を開いて承認してください。</p>
      {deviceName && <p className="muted">この端末: {deviceName}</p>}
      {verificationCode && (
        <Field label="確認コード">
          <input readOnly value={verificationCode} />
        </Field>
      )}
      <details className="gate-options" open={!verificationCode}>
        <summary>承認リンク・IDで承認する</summary>
        <Field label="この端末の承認ID">
          <input readOnly value={id ?? ""} />
        </Field>
        <Button label="承認リンクをコピー" onClick={copy} isLoading={busy} isDisabled={!id} />
        {message && <output className="success">{message}</output>}
      </details>
      {hasRecoveryKey && (
        <details className="gate-options">
          <summary>承認済み端末が使えない場合</summary>
          <form onSubmit={submitRecovery}>
            <Field label="復旧キー">
              <input
                type="password"
                autoComplete="off"
                required
                value={recoveryKey}
                onChange={changeRecoveryKey}
                disabled={busy}
              />
            </Field>
            <label className="checkbox">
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
              isLoading={busy}
            />
          </form>
        </details>
      )}
    </>
  );
}

function useLinkedDeviceApproval(id: string, linkFingerprint?: string) {
  const userId = useVault((state) => state.session?.userId);
  const deviceId = useVault((state) => state.session?.deviceId);
  const queryClient = useQueryClient();
  const [code, setCode] = useState("");
  const { busy, message, perform } = useAsyncAction();
  const devicesQuery = useQuery({
    queryKey: queryKeys.devices(userId, deviceId),
    queryFn: ({ signal }) => api.v1.devices.list(signal),
    select: (devices) =>
      devices.find((device) => device.status === "pending" && device.id === id) ?? null,
  });
  const target = devicesQuery.data;
  const hasEnrolledKeys = Boolean(
    target?.keyFingerprint && target.signPublicKey && target.encryptPublicKey,
  );
  const expectedCode = target?.keyFingerprint ? formatVerificationCode(target.keyFingerprint) : "";
  const effectiveCode =
    code || (linkFingerprint && target?.keyFingerprint === linkFingerprint ? expectedCode : "");
  const invalidate = () =>
    queryClient.invalidateQueries({ queryKey: queryKeys.devicesRoot, refetchType: "none" });
  const approveMutation = useMutation({
    mutationFn: () => {
      if (!target) throw new Error("承認対象の端末が見つかりません");
      return approveDevice(target, effectiveCode, !code ? linkFingerprint : undefined);
    },
    onSuccess: invalidate,
  });
  const rejectMutation = useMutation({
    mutationFn: () => rejectDevice(id),
    onSuccess: invalidate,
  });
  const changeCode = (e: ChangeEvent<HTMLInputElement>) => setCode(e.target.value);
  const approve = () => perform(() => approveMutation.mutateAsync(), "端末を承認しました");
  const reject = () => perform(() => rejectMutation.mutateAsync(), "端末の承認を拒否しました");
  return { target, hasEnrolledKeys, effectiveCode, busy, message, changeCode, approve, reject };
}

function LinkedDeviceApproval({ id, fingerprint }: { id: string; fingerprint?: string }) {
  const { target, hasEnrolledKeys, effectiveCode, busy, message, changeCode, approve, reject } =
    useLinkedDeviceApproval(id, fingerprint);
  if (message) return <output className="success">{message}</output>;
  if (!target)
    return (
      <output>
        {target === null
          ? "このアカウントに該当する承認待ちの端末がありません。"
          : "承認対象の端末を確認しています…"}
      </output>
    );
  return (
    <>
      <p>ご自身の新しい端末に表示された情報と一致することを確認してください。</p>
      <p>
        <strong>{target.name}</strong>
      </p>
      <Field label="承認対象の端末ID">
        <input readOnly value={target.id} />
      </Field>
      {hasEnrolledKeys ? (
        <Field label="確認コード">
          <input
            value={effectiveCode}
            onChange={changeCode}
            placeholder="XXXX-XXXX-XXXX-XXXX"
            autoComplete="off"
            spellCheck={false}
          />
        </Field>
      ) : (
        <p className="notice" role="alert">
          承認対象端末の公開鍵が登録されていません
        </p>
      )}
      <div className="modal-actions">
        <Button
          label="この端末を承認"
          variant="primary"
          isLoading={busy}
          isDisabled={!hasEnrolledKeys}
          onClick={approve}
        />
        <Button label="拒否" isLoading={busy} onClick={reject} />
      </div>
    </>
  );
}

export function DeviceApprovalDialog({
  id,
  fingerprint,
  close,
  devices,
}: {
  id: string;
  fingerprint?: string;
  close: () => void;
  devices: () => void;
}) {
  const connected = useVault((state) => Boolean(state.session?.approved));
  return (
    <Modal title="新しい端末の承認" close={close}>
      {!connected ? (
        <>
          <p>このアカウントの承認済み端末でログインしてください。</p>
          <Button label="端末管理を開く" onClick={devices} />
        </>
      ) : (
        <LinkedDeviceApproval id={id} fingerprint={fingerprint} />
      )}
    </Modal>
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
    <output className="device-approval-banner">
      <span className="device-icon">
        <Icon name="shield" />
      </span>
      <div className="device-approval-banner-body">
        <strong>{title}</strong>
        <small>{detail}</small>
      </div>
      <Button label="確認する" variant="primary" size="sm" onClick={onReview} />
    </output>
  );
}

function usePendingApprovalModal(pendingDevices: Device[]) {
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [outcome, setOutcome] = useState("");
  const selected: Device | null =
    pendingDevices.find((device) => device.id === selectedId) ?? pendingDevices.at(0) ?? null;
  const selectDevice = (id: string) => {
    setSelectedId(id);
    setOutcome("");
  };
  return { selected, outcome, setOutcome, selectDevice };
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
      className={`pending-device-option ${selected ? "active" : ""}`}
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
  const { selected, outcome, setOutcome, selectDevice } = usePendingApprovalModal(pendingDevices);

  return (
    <Modal title="新しい端末の承認" close={close}>
      {isLoading && !pendingDevices.length ? (
        <output>承認待ちの端末を確認しています…</output>
      ) : !selected ? (
        <output className="success">{outcome || "承認待ちの端末はありません。"}</output>
      ) : (
        <>
          {outcome && <output className="success">{outcome}</output>}
          {pendingDevices.length > 1 && (
            <fieldset className="pending-device-picker" aria-label="承認待ちの端末">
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
          <PendingDeviceReview
            key={`${selected.id}:${selected.keyFingerprint ?? ""}`}
            target={selected}
            onCompleted={setOutcome}
          />
        </>
      )}
    </Modal>
  );
}

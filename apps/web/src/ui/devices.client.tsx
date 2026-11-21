import { type ComponentProps, type SubmitEvent, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type Device } from "@veylo/shared";
import { Button } from "@astryxdesign/core/Button";
import { api } from "@veylo/api-client";
import {
  useVault,
  connect,
  checkApproval,
  syncNow,
  disconnect,
  addPasskey,
  migrateToPasskey,
  revokePasskey,
  reauthenticate,
} from "../application/vault.client";
import { Icon } from "./icon";
import { Field, Modal } from "./components.client";
import { queryKeys } from "./query-client";
import { run, useAsyncAction } from "./use-async-action";
import { deviceApprovalHashPrefix } from "./use-app-link";

async function loadDeviceSettings(signal?: AbortSignal) {
  const devices = await api.v1.devices.list(signal);
  const sessions = await api.v1.sessions.list(signal);
  return { devices, sessionCount: sessions.length };
}

async function changeDevice(id: string, action: "approve" | "revoke") {
  await reauthenticate();
  if (action === "approve") await api.v1.devices.approve(id);
  else await api.v1.devices.revoke(id);
}

function usePendingDeviceApproval() {
  const id = useVault((state) => state.session?.deviceId);
  const { busy, message, perform } = useAsyncAction();
  const copy = () =>
    perform(async () => {
      if (id)
        await navigator.clipboard.writeText(`${location.origin}/${deviceApprovalHashPrefix}${id}`);
    }, "承認リンクをコピーしました");
  return { id, busy, message, copy };
}

export function PendingDeviceApproval() {
  const { id, busy, message, copy } = usePendingDeviceApproval();
  return (
    <>
      <p className="notice">承認リンクをコピーし、ご自身の承認済み端末で開いてください。</p>
      <Field label="この端末の承認ID">
        <input readOnly value={id ?? ""} />
      </Field>
      <Button label="承認リンクをコピー" onClick={copy} isLoading={busy} isDisabled={!id} />
      {message && <output className="success">{message}</output>}
    </>
  );
}

function useLinkedDeviceApproval(id: string) {
  const userId = useVault((state) => state.session?.userId);
  const queryClient = useQueryClient();
  const { busy, message, perform } = useAsyncAction();
  const devicesQuery = useQuery({
    queryKey: queryKeys.devices(userId),
    queryFn: ({ signal }) => api.v1.devices.list(signal),
    select: (devices) =>
      devices.find((device) => device.status === "pending" && device.id === id) ?? null,
  });
  const approveMutation = useMutation({
    mutationFn: () => changeDevice(id, "approve"),
    onSuccess: () =>
      queryClient.invalidateQueries({ queryKey: queryKeys.devicesRoot, refetchType: "none" }),
  });
  const approve = () => perform(() => approveMutation.mutateAsync(), "端末を承認しました");
  return { target: devicesQuery.data, busy, message, approve };
}

function LinkedDeviceApproval({ id }: { id: string }) {
  const { target, busy, message, approve } = useLinkedDeviceApproval(id);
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
      <p>ご自身の新しい端末に表示された承認IDと一致することを確認してください。</p>
      <p>
        <strong>{target.name}</strong>
      </p>
      <Field label="承認対象の端末ID">
        <input readOnly value={target.id} />
      </Field>
      <Button label="この端末を承認" variant="primary" isLoading={busy} onClick={approve} />
    </>
  );
}

export function DeviceApprovalDialog({
  id,
  close,
  devices,
}: {
  id: string;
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
        <LinkedDeviceApproval id={id} />
      )}
    </Modal>
  );
}

function useDeviceSettingsModel() {
  const cloud = useVault((state) => !!state.session);
  const approved = useVault((state) => state.session?.approved);
  const { busy, message, perform } = useAsyncAction();
  const registerLegacy = () => perform(() => connect("register"), "パスキーを登録しました");
  const login = () => perform(() => connect("login"));
  const verifyApproval = () => perform(checkApproval);
  const endSession = () => perform(disconnect);
  return {
    cloud,
    approved,
    busy,
    message,
    perform,
    registerLegacy,
    login,
    verifyApproval,
    endSession,
  };
}

export default function DeviceSettings({ close }: { close: () => void }) {
  const registered = useVault((state) => !!state.accountId || !!state.bundle?.passkeyAccess);
  const {
    cloud,
    approved,
    busy,
    message,
    perform,
    registerLegacy,
    login,
    verifyApproval,
    endSession,
  } = useDeviceSettingsModel();
  return (
    <>
      <div className="settings-banner">
        <Icon name="cloud" size={28} />
        <div>
          <h3>端末間同期</h3>
          <p>
            {cloud
              ? approved
                ? "この端末は承認済みです。"
                : "この端末は承認待ちです。"
              : registered
                ? "同期するにはログインしてください。"
                : "この端末に保存しています。"}
          </p>
        </div>
      </div>
      {!cloud ? (
        <>
          {!registered && <EnableSync legacy={registerLegacy} busy={busy} />}
          <Button label="パスキーでログイン" isLoading={busy} onClick={login} />
        </>
      ) : !approved ? (
        <>
          <PendingDeviceApproval />
          <Button label="承認状態を確認" isLoading={busy} onClick={verifyApproval} />
          <Button label="セッションを終了" isLoading={busy} onClick={endSession} />
        </>
      ) : (
        <ApprovedDevices close={close} busy={busy} perform={perform} />
      )}
      {message && <output className="success">{message}</output>}
    </>
  );
}

const enableSync = (key: string) => connect("register", key);
function EnableSync({ legacy, busy }: { legacy: () => void; busy: boolean }) {
  return (
    <>
      <RecoveryConfirmation
        label="パスキーを設定して同期"
        action={enableSync}
        success="パスキーを登録しました"
        disabled={busy}
      />
      <details className="gate-options">
        <summary>パスキーで解除できない環境の場合</summary>
        <p>同期のログインにパスキーを使い、保管庫はマスターパスワードで開きます。</p>
        <Button label="従来の方式で同期" isLoading={busy} onClick={legacy} />
      </details>
    </>
  );
}

function useRecoveryConfirmation(action: (key: string) => Promise<unknown>, success: string) {
  const [key, setKey] = useState("");
  const { perform, busy, message } = useAsyncAction();
  const changeKey: NonNullable<ComponentProps<"input">["onChange"]> = (event) =>
    setKey(event.target.value);
  const clear = () => setKey("");
  const submit = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    return perform(() => action(key), success, clear);
  };
  return { key, busy, message, changeKey, submit };
}

function RecoveryConfirmation({
  label,
  action,
  success,
  disabled,
}: {
  label: string;
  action: (key: string) => Promise<unknown>;
  success: string;
  disabled?: boolean;
}) {
  const { key, busy, message, changeKey, submit } = useRecoveryConfirmation(action, success);
  return (
    <form onSubmit={submit}>
      <Field label="復旧キー">
        <input
          type="password"
          autoComplete="off"
          required
          value={key}
          onChange={changeKey}
          disabled={busy || disabled}
        />
      </Field>
      <Button
        label={label}
        type="submit"
        variant="primary"
        isLoading={busy}
        isDisabled={disabled}
      />
      {message && <output className="success">{message}</output>}
    </form>
  );
}

function useRegisteredPasskeys() {
  const userId = useVault((state) => state.session?.userId);
  const { busy: actionBusy, perform } = useAsyncAction();
  const [opened, setOpened] = useState(false);
  const passkeysQuery = useQuery({
    queryKey: queryKeys.passkeys(userId),
    queryFn: ({ signal }) => api.v1.auth.passkeys.list(signal),
    enabled: opened,
  });
  const load = () => {
    if (!opened) {
      setOpened(true);
      return;
    }
    run(() => passkeysQuery.refetch());
  };
  const entries = passkeysQuery.data;
  const unlockCount = entries?.filter((entry) => entry.unlocks).length ?? 0;
  const rows = entries?.map(({ id, unlocks }) => ({
    id,
    unlocks,
    revoke: () => perform(() => revokePasskey(id)),
    disabled: entries.length < 2 || (unlocks && unlockCount < 2),
  }));
  return { rows, busy: actionBusy || passkeysQuery.isFetching, load };
}

function RegisteredPasskeys() {
  const { rows, busy, load } = useRegisteredPasskeys();
  if (!rows) return <Button label="パスキーの一覧を表示" onClick={load} isLoading={busy} />;
  return (
    <ul>
      {rows.map(({ id, unlocks, revoke, disabled }) => (
        <li key={id} className="device-row">
          <span>
            {id.slice(-8)} · {unlocks ? "保管庫を開けます" : "ログイン用"}
          </span>
          <Button
            label="パスキーを失効"
            size="sm"
            onClick={revoke}
            isLoading={busy}
            isDisabled={disabled}
          />
        </li>
      ))}
    </ul>
  );
}

function PasskeySettings({
  registerSpare,
  busy,
}: {
  registerSpare: () => Promise<void>;
  busy: boolean;
}) {
  const hasAccess = useVault((state) => !!state.bundle?.passkeyAccess);
  return (
    <details className="gate-options">
      <summary>パスキーを管理</summary>
      {hasAccess ? (
        <>
          <RecoveryConfirmation
            label="予備のパスキーを登録"
            action={addPasskey}
            success="予備のパスキーを登録しました"
          />
          <details>
            <summary>登録済みのパスキーに保管庫の解除を追加</summary>
            <RecoveryConfirmation
              label="このパスキーで解除できるようにする"
              action={migrateToPasskey}
              success="パスキーで解除できます"
            />
          </details>
        </>
      ) : (
        <Button label="予備のパスキーを登録" isLoading={busy} onClick={registerSpare} />
      )}
      <RegisteredPasskeys />
    </details>
  );
}

function PasskeyMigration() {
  const hasAccess = useVault((state) => !!state.bundle?.passkeyAccess);
  if (hasAccess) return <p>パスキーでログインすると、保管庫も開きます。</p>;
  return (
    <RecoveryConfirmation
      label="パスキーだけで開けるようにする"
      action={migrateToPasskey}
      success="パスキーで解除できます"
    />
  );
}

function useApprovedDevicesModel({
  close,
  perform,
}: {
  close: () => void;
  perform: ReturnType<typeof useAsyncAction>["perform"];
}) {
  const userId = useVault((state) => state.session?.userId);
  const currentDeviceId = useVault((state) => state.session?.deviceId);
  const [approvalId, setApprovalId] = useState("");
  const settingsQuery = useQuery({
    queryKey: queryKeys.deviceSettings(userId),
    queryFn: ({ signal }) => loadDeviceSettings(signal),
  });
  const changeDeviceMutation = useMutation({
    mutationFn: ({ id, action }: { id: string; action: "approve" | "revoke" }) =>
      changeDevice(id, action),
  });
  const data = settingsQuery.data ?? { devices: [], sessionCount: 0 };
  const sync = () => perform(syncNow, "同期を実行しました");
  const logout = () => perform(disconnect, "", close);
  const revokeAllSessions = () => perform(() => disconnect(true), "", close);
  const registerSpare = () => perform(addPasskey, "予備のパスキーを登録しました");
  const changeApprovalId: NonNullable<ComponentProps<"input">["onChange"]> = (e) =>
    setApprovalId(e.target.value);
  const rows = data.devices.map((device) => ({
    device,
    changeStatus: () =>
      perform(async () => {
        await changeDeviceMutation.mutateAsync({
          id: device.id,
          action: device.status === "pending" ? "approve" : "revoke",
        });
        setApprovalId("");
        if (device.id === currentDeviceId) await disconnect();
        else await settingsQuery.refetch({ throwOnError: true });
      }, "端末を更新しました"),
  }));
  return {
    currentDeviceId,
    data,
    approvalId,
    changeApprovalId,
    sync,
    logout,
    revokeAllSessions,
    registerSpare,
    rows,
  };
}

function DeviceRow({
  device,
  currentDeviceId,
  approvalId,
  changeStatus,
}: {
  device: Device;
  currentDeviceId: string | undefined;
  approvalId: string;
  changeStatus: () => Promise<void>;
}) {
  const statusLabel =
    device.status === "approved"
      ? "承認済み"
      : device.status === "pending"
        ? "承認待ち"
        : "失効済み";
  return (
    <div className="device-row">
      <span className="device-icon">
        <Icon name="shield" />
      </span>
      <div>
        <strong>{device.name}</strong>
        <small>
          {device.id === currentDeviceId && "この端末 · "}
          {device.id.slice(0, 8)} · {statusLabel}
        </small>
      </div>
      {device.status !== "revoked" && (
        <Button
          label={device.status === "pending" ? "承認" : "失効"}
          size="sm"
          isDisabled={device.status === "pending" && approvalId.trim() !== device.id}
          onClick={changeStatus}
        />
      )}
    </div>
  );
}

function ApprovedDevices({
  close,
  busy,
  perform,
}: {
  close: () => void;
  busy: boolean;
  perform: ReturnType<typeof useAsyncAction>["perform"];
}) {
  const readyToSync = useVault((state) => !state.pendingKeys);
  const {
    currentDeviceId,
    data,
    approvalId,
    changeApprovalId,
    sync,
    logout,
    revokeAllSessions,
    registerSpare,
    rows,
  } = useApprovedDevicesModel({ close, perform });
  return (
    <>
      <div className="modal-actions">
        <Button
          label="今すぐ同期"
          icon={<Icon name="sync" />}
          isDisabled={!readyToSync}
          onClick={sync}
        />
        <Button label="セッションを終了" onClick={logout} />
        <Button label="すべてのセッションを終了" isLoading={busy} onClick={revokeAllSessions} />
      </div>
      <PasskeyMigration />
      <PasskeySettings registerSpare={registerSpare} busy={busy} />
      <p>
        セッションの終了は端末の承認を保持します。端末を失効すると、再ログイン後に再承認が必要です。
      </p>
      <h3 className="settings-heading">
        登録端末 <small>{data.sessionCount}個の有効なセッション</small>
      </h3>
      {data.devices.some((device) => device.status === "pending") && (
        <>
          <p>新しい端末に表示された承認IDを入力してください。一致する端末だけを承認できます。</p>
          <Field label="新しい端末の承認ID">
            <input
              value={approvalId}
              onChange={changeApprovalId}
              autoComplete="off"
              spellCheck={false}
            />
          </Field>
        </>
      )}
      {rows.map(({ device, changeStatus }) => (
        <DeviceRow
          key={device.id}
          device={device}
          currentDeviceId={currentDeviceId}
          approvalId={approvalId}
          changeStatus={changeStatus}
        />
      ))}
    </>
  );
}

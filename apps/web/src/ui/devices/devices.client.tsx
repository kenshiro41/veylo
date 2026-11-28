import { type QueryClient, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type ChangeEvent, type ComponentProps, type SubmitEvent, useState } from "react";
import { parseApprovalRequest } from "@/application/devices/device-trust.client";
import {
  addPasskey,
  approveDevice,
  checkApproval,
  connect,
  disconnect,
  isCloudAccount,
  listDevicesAndRememberRevocations,
  logout,
  rejectDevice,
  revokeDevice,
  syncNow,
  useVault,
} from "@/application/vault.client";
import {
  DeviceApprovalConfirmation,
  DevicePairing,
  PendingDeviceApproval,
} from "@/ui/devices/device-approval.client";
import {
  LocalPasskeySettings,
  PasskeyMigration,
  PasskeySettings,
} from "@/ui/devices/passkeys-section.client";
import { useAsyncAction } from "@/ui/hooks/use-async-action";
import { Button } from "@/ui/primitives/button.client";
import { Field } from "@/ui/primitives/field.client";
import { Icon } from "@/ui/primitives/icon";
import { queryKeys } from "@/ui/query-client";
import { api } from "@veylo/api-client";
import { type Device } from "@veylo/shared";
import deviceStyles from "@/ui/devices/devices.module.css";
import styles from "@/ui/primitives/surface.module.css";

export {
  DeviceApprovalBanner,
  DeviceApprovalDialog,
  PendingApprovalModal,
  PendingDeviceApproval,
} from "@/ui/devices/device-approval.client";

async function loadDeviceSettings(userId?: string, signal?: AbortSignal) {
  const devices = await listDevicesAndRememberRevocations(userId, signal);
  const sessions = await api.v1.sessions.list(signal);
  return { devices, sessionCount: sessions.length };
}

function useDeviceSettingsModel(close: () => void) {
  const cloud = useVault((state) => !!state.session);
  const approved = useVault((state) => state.session?.approved && !state.approvalRequest);
  const { busy, message, perform } = useAsyncAction();
  const login = () => perform(() => connect("login"));
  const verifyApproval = () => perform(checkApproval);
  const endSession = () => perform(disconnect);
  const signOut = () => perform(logout, "", close);
  return {
    cloud,
    approved,
    busy,
    message,
    perform,
    login,
    verifyApproval,
    endSession,
    signOut,
  };
}

export default function DeviceSettings({ close }: { close: () => void }) {
  const registered = useVault(isCloudAccount);
  const { cloud, approved, busy, message, perform, login, verifyApproval, endSession, signOut } =
    useDeviceSettingsModel(close);
  return (
    <>
      <div className={styles.banner}>
        <span className={styles.bannerIcon} aria-hidden="true">
          <Icon name="cloud" size={24} />
        </span>
        <div className={styles.bannerBody}>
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
          {!registered && <EnableSync busy={busy} perform={perform} />}
          {!registered && <LocalPasskeySettings busy={busy} />}
          <div className={styles.actions}>
            <Button label="パスキーでログイン" busy={busy} onClick={login} />
            {registered && <Button label="ログアウト" busy={busy} onClick={signOut} />}
          </div>
        </>
      ) : !approved ? (
        <>
          <PendingDeviceApproval />
          <div className={styles.actions}>
            <Button label="承認状態を確認" busy={busy} onClick={verifyApproval} />
            <Button label="セッションを終了" busy={busy} onClick={endSession} />
            <Button label="ログアウト" busy={busy} onClick={signOut} />
          </div>
        </>
      ) : (
        <ApprovedDevices close={close} busy={busy} perform={perform} />
      )}
      {message && <output className={styles.success}>{message}</output>}
    </>
  );
}

function useEnableSync(perform: ReturnType<typeof useAsyncAction>["perform"]) {
  const [key, setKey] = useState("");
  const changeKey: NonNullable<ComponentProps<"input">["onChange"]> = (event) =>
    setKey(event.target.value);
  const clearKey = () => setKey("");
  const submit = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    return perform(() => connect("register", key), "パスキーを登録しました", clearKey);
  };
  return { key, changeKey, submit };
}

function EnableSync({
  busy,
  perform,
}: {
  busy: boolean;
  perform: ReturnType<typeof useAsyncAction>["perform"];
}) {
  const { key, changeKey, submit } = useEnableSync(perform);
  return (
    <form onSubmit={submit}>
      <Field label="復旧キー">
        <input
          type="password"
          autoComplete="off"
          required
          value={key}
          onChange={changeKey}
          disabled={busy}
        />
      </Field>
      <Button label="パスキーを設定して同期" type="submit" variant="primary" busy={busy} />
    </form>
  );
}

function deviceStatusLabel(status: Device["status"]) {
  if (status === "approved") return "承認済み";
  if (status === "pending") return "承認待ち";
  if (status === "rejected") return "拒否済み";
  return "失効済み";
}

function createSessionActions({
  perform,
  close,
  queryClient,
  userId,
  currentDeviceId,
}: {
  perform: ReturnType<typeof useAsyncAction>["perform"];
  close: () => void;
  queryClient: QueryClient;
  userId: string | undefined;
  currentDeviceId: string | undefined;
}) {
  const sync = () => perform(syncNow, "同期を実行しました");
  const endSession = () => perform(disconnect, "", close);
  const revokeAllSessions = () => perform(() => disconnect(true), "", close);
  const signOut = () => perform(logout, "", close);
  const registerSpare = () =>
    perform(async () => {
      await addPasskey();
      await queryClient.invalidateQueries({
        queryKey: queryKeys.passkeys(userId, currentDeviceId),
      });
    }, "予備のパスキーを登録しました");
  return { sync, logout: endSession, revokeAllSessions, signOut, registerSpare };
}

function useDeviceSettingsQueries(userId?: string, currentDeviceId?: string) {
  const settingsQuery = useQuery({
    queryKey: queryKeys.deviceSettings(userId, currentDeviceId),
    queryFn: ({ signal }) => loadDeviceSettings(userId, signal),
  });
  const approveMutation = useMutation({
    mutationFn: ({ device, code }: { device: Device; code: string }) => approveDevice(device, code),
  });
  const rejectMutation = useMutation({ mutationFn: (id: string) => rejectDevice(id) });
  const revokeMutation = useMutation({ mutationFn: (id: string) => revokeDevice(id) });
  return { settingsQuery, approveMutation, rejectMutation, revokeMutation };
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
  const queryClient = useQueryClient();
  const [approvalInput, setApprovalInput] = useState("");
  const [confirmation, setConfirmation] = useState("");
  const request = parseApprovalRequest(approvalInput);
  const { settingsQuery, approveMutation, rejectMutation, revokeMutation } =
    useDeviceSettingsQueries(userId, currentDeviceId);
  const data = settingsQuery.data ?? { devices: [], sessionCount: 0 };
  const sessionActions = createSessionActions({
    perform,
    close,
    queryClient,
    userId,
    currentDeviceId,
  });
  const changeApprovalInput = (event: ChangeEvent<HTMLTextAreaElement>) =>
    setApprovalInput(event.target.value);
  const clearApprovalInput = () => setApprovalInput("");
  const rows = data.devices.map((device) => {
    const canApprove =
      request &&
      request.userId === userId &&
      request.deviceId === device.id &&
      (device.status === "pending" || device.status === "approved");
    return {
      device,
      canApprove: Boolean(canApprove),
      changeStatus: () =>
        perform(
          async () => {
            if (canApprove)
              setConfirmation(await approveMutation.mutateAsync({ device, code: approvalInput }));
            else await revokeMutation.mutateAsync(device.id);
            if (device.id === currentDeviceId) {
              close();
              return;
            }
            await queryClient.invalidateQueries({
              queryKey: queryKeys.devicesRoot,
              refetchType: "none",
            });
            await settingsQuery.refetch({ throwOnError: true });
          },
          "端末を更新しました",
          clearApprovalInput,
        ),
      rejectPending: () =>
        perform(
          async () => {
            await rejectMutation.mutateAsync(device.id);
            await queryClient.invalidateQueries({
              queryKey: queryKeys.devicesRoot,
              refetchType: "none",
            });
            await settingsQuery.refetch({ throwOnError: true });
          },
          "端末の承認を拒否しました",
          clearApprovalInput,
        ),
    };
  });
  return {
    currentDeviceId,
    data,
    approvalInput,
    confirmation,
    changeApprovalInput,
    ...sessionActions,
    rows,
  };
}

function DeviceRow({
  device,
  currentDeviceId,
  canApprove,
  changeStatus,
  rejectPending,
}: {
  device: Device;
  currentDeviceId: string | undefined;
  canApprove: boolean;
  changeStatus: () => Promise<void>;
  rejectPending: () => Promise<void>;
}) {
  const active = device.status === "approved" || device.status === "pending";
  return (
    <div className={deviceStyles.row} data-testid="device-row">
      <span className={deviceStyles.icon} aria-hidden="true">
        <Icon name="shield" />
      </span>
      <div className={deviceStyles.body}>
        <strong>{device.name}</strong>
        <small>
          {device.id === currentDeviceId && "この端末 · "}
          {device.id.slice(0, 8)} · {deviceStatusLabel(device.status)}
          {device.sessionCount !== undefined && device.sessionCount > 0
            ? ` · ${device.sessionCount}セッション`
            : ""}
        </small>
      </div>
      {active && (
        <div className={styles.actionsCompact}>
          <Button
            label={device.status === "pending" || canApprove ? "承認" : "失効"}
            size="sm"
            disabled={device.status === "pending" && !canApprove}
            onClick={changeStatus}
          />
          {device.status === "pending" && <Button label="拒否" size="sm" onClick={rejectPending} />}
        </div>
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
    approvalInput,
    confirmation,
    changeApprovalInput,
    sync,
    logout: endSession,
    revokeAllSessions,
    signOut,
    registerSpare,
    rows,
  } = useApprovedDevicesModel({ close, perform });
  return (
    <>
      <div className={styles.actions}>
        <Button
          label="今すぐ同期"
          icon={<Icon name="sync" />}
          disabled={!readyToSync}
          onClick={sync}
        />
        <Button label="セッションを終了" onClick={endSession} />
        <Button label="すべてのセッションを終了" busy={busy} onClick={revokeAllSessions} />
        <Button label="ログアウト" busy={busy} onClick={signOut} />
      </div>
      <DevicePairing />
      <PasskeyMigration />
      <PasskeySettings registerSpare={registerSpare} busy={busy} />
      <p>
        セッションの終了は端末の承認を保持します。端末を失効すると、再ログイン後に再承認が必要です。
      </p>
      <h3 className={styles.sectionHeading}>
        <span>登録端末</span>
        <small className={styles.sectionMeta}>{data.sessionCount}個の有効なセッション</small>
      </h3>
      {confirmation && <DeviceApprovalConfirmation confirmation={confirmation} />}
      {data.devices.some(
        (device) =>
          device.id !== currentDeviceId &&
          (device.status === "pending" || device.status === "approved"),
      ) && (
        <Field label="承認リクエスト">
          <textarea
            value={approvalInput}
            onChange={changeApprovalInput}
            rows={3}
            maxLength={200}
            autoComplete="off"
            spellCheck={false}
          />
        </Field>
      )}
      {rows.map(({ device, canApprove, changeStatus, rejectPending }) => (
        <DeviceRow
          key={device.id}
          device={device}
          currentDeviceId={currentDeviceId}
          canApprove={canApprove}
          changeStatus={changeStatus}
          rejectPending={rejectPending}
        />
      ))}
    </>
  );
}

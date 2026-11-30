import { type QueryClient, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type ChangeEvent, useState } from "react";
import { loadDeviceTrust, parseApprovalRequest } from "@/application/devices/device-trust.client";
import { runtime } from "@/application/vault-runtime.client";
import {
  addPasskey,
  approveDevice,
  disconnect,
  listDevicesAndRememberRevocations,
  logout,
  rejectDevice,
  revokeDevice,
  syncNow,
  useVault,
} from "@/application/vault.client";
import { ApprovalCamera } from "@/ui/devices/approval-camera.client";
import { DeviceApprovalConfirmation, DevicePairing } from "@/ui/devices/device-approval.client";
import { PasskeyMigration, PasskeySettings } from "@/ui/devices/passkeys-section.client";
import { type useAsyncAction } from "@/ui/hooks/use-async-action";
import { Button } from "@/ui/primitives/button.client";
import { Field } from "@/ui/primitives/field.client";
import { Icon } from "@/ui/primitives/icon";
import { SectionHeading } from "@/ui/primitives/section-heading.client";
import { queryKeys } from "@/ui/query-client";
import { api } from "@veylo/api-client";
import { type Device } from "@veylo/shared";
import deviceStyles from "@/ui/devices/devices.module.css";
import styles from "@/ui/primitives/surface.module.css";

async function loadDeviceSettings(userId?: string, signal?: AbortSignal) {
  const devices = await listDevicesAndRememberRevocations(userId, signal);
  const sessions = await api.v1.sessions.list(signal);
  const pendingPins = userId
    ? ((await loadDeviceTrust(runtime.requireStore(userId), userId)).pendingPins ?? [])
    : [];
  return { devices, sessionCount: sessions.length, pendingPins };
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
  return { sync, endSession, revokeAllSessions, signOut, registerSpare };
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

function pendingResolutionActions(
  data: Awaited<ReturnType<typeof loadDeviceSettings>>,
  perform: ReturnType<typeof useAsyncAction>["perform"],
  reload: () => Promise<unknown>,
) {
  const unresolved = data.pendingPins.filter(
    ({ id }) =>
      !data.devices.some(
        (device) =>
          device.id === id && (device.status === "approved" || device.status === "pending"),
      ),
  );
  return unresolved.map(({ id }) => ({
    id,
    reject: () =>
      perform(async () => {
        await rejectDevice(id, true);
        await reload();
      }, "未確定の端末承認を取り消しました。鍵を更新してください"),
  }));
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
  const data = settingsQuery.data ?? { devices: [], sessionCount: 0, pendingPins: [] };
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
  const localReject = pendingResolutionActions(data, perform, () =>
    settingsQuery.refetch({ throwOnError: true }),
  );
  return {
    localReject,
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

function UncertainApprovals({
  hasPending,
  actions: localReject,
}: {
  hasPending: boolean;
  actions: ReturnType<typeof pendingResolutionActions>;
}) {
  return (
    <>
      {hasPending && (
        <p>
          未確定の端末承認があります。承認済み端末は公開鍵を直接照合して確定し、不要な端末は拒否・失効して鍵を更新してください。
        </p>
      )}
      {localReject.map(({ id, reject }) => (
        <div key={id} className={styles.actionsCompact}>
          <span>{id.slice(0, 8)} · 未確定の端末承認</span>
          <Button label="未確定の承認を取り消す" onClick={reject} />
        </div>
      ))}
    </>
  );
}

export function ApprovedDevices({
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
    localReject,
    currentDeviceId,
    data,
    approvalInput,
    confirmation,
    changeApprovalInput,
    sync,
    endSession,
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
        <Button label="クラウド同期を停止" onClick={endSession} />
        <Button label="全端末の同期を停止" busy={busy} onClick={revokeAllSessions} />
      </div>
      <p>
        クラウド同期を停止しても、この端末で編集を続けられます（端末の承認も維持されます）。端末を失効すると、次回ログイン時に再承認が必要です。
      </p>
      <SectionHeading>アカウントの切り替え</SectionHeading>
      <p>
        ログアウトすると保管庫を閉じて初回画面へ戻ります。この端末の暗号化データ・未同期の変更・端末の承認はアカウント別に保持されます。
      </p>
      <div className={styles.actions}>
        <Button label="ログアウト（別アカウントへ切り替え）" busy={busy} onClick={signOut} />
      </div>
      <DevicePairing />
      <PasskeyMigration />
      <PasskeySettings registerSpare={registerSpare} busy={busy} />
      <SectionHeading meta={`有効なセッション ${data.sessionCount}件`}>登録端末</SectionHeading>
      <ApprovalCamera />
      <UncertainApprovals hasPending={data.pendingPins.length > 0} actions={localReject} />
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

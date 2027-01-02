import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type ChangeEvent, useState } from "react";
import { reauthenticate } from "@/application/account/passkeys.client";
import { loadDeviceTrust, parseApprovalRequest } from "@/application/devices/device-trust.client";
import { runtime } from "@/application/vault-runtime.client";
import {
  approveDevice,
  disconnect,
  listDevicesAndRememberRevocations,
  logout,
  rejectDevice,
  revokeDevice,
  syncNow,
  useVault,
} from "@/application/vault.client";
import { AccountDisplayNameForm } from "@/ui/devices/account-display-name-form.client";
import { ApprovalCamera } from "@/ui/devices/approval-camera.client";
import { DeviceApprovalConfirmation, DevicePairing } from "@/ui/devices/device-approval.client";
import { PasskeySettings } from "@/ui/devices/passkeys-section.client";
import { PushNotificationSettings } from "@/ui/devices/push-settings.client";
import { SecurityEvents, SessionRows } from "@/ui/devices/session-security.client";
import { formatDateTime } from "@/ui/format-date-time";
import { type useAsyncAction } from "@/ui/hooks/use-async-action";
import { Button } from "@/ui/primitives/button.client";
import { Disclosure } from "@/ui/primitives/disclosure.client";
import { Field } from "@/ui/primitives/field.client";
import { Icon } from "@/ui/primitives/icon";
import { SectionHeading } from "@/ui/primitives/section-heading.client";
import { queryKeys } from "@/ui/query-client";
import { api } from "@veylo/api-client";
import { type Device, PQ_REVIEW } from "@veylo/shared";
import deviceStyles from "@/ui/devices/devices.module.css";
import styles from "@/ui/primitives/surface.module.css";

async function loadDeviceSettings(userId?: string, signal?: AbortSignal) {
  const devices = await listDevicesAndRememberRevocations(userId, signal);
  const sessions = await api.v1.sessions.list(signal);
  const pendingPins = userId
    ? ((await loadDeviceTrust(runtime.requireStore(userId), userId)).pendingPins ?? [])
    : [];
  return { devices, sessions, pendingPins };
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
}: {
  perform: ReturnType<typeof useAsyncAction>["perform"];
  close: () => void;
}) {
  const sync = () => perform(syncNow, "同期を実行しました");
  const endSession = () => perform(disconnect, "", close);
  const revokeAllSessions = () => perform(() => disconnect(true), "", close);
  const signOut = () => perform(logout, "", close);
  return { sync, endSession, revokeAllSessions, signOut };
}

function useDeviceSettingsQueries(userId?: string, currentDeviceId?: string) {
  const settingsQuery = useQuery({
    queryKey: queryKeys.deviceSettings(userId, currentDeviceId),
    queryFn: ({ signal }) => loadDeviceSettings(userId, signal),
  });
  const eventsQuery = useQuery({
    queryKey: [...queryKeys.deviceSettings(userId, currentDeviceId), "events"],
    queryFn: ({ signal }) => api.v1.sessions.events(signal),
    enabled: settingsQuery.isSuccess,
    refetchOnReconnect: true,
    refetchOnWindowFocus: true,
  });
  const approveMutation = useMutation({
    mutationFn: ({ device, code }: { device: Device; code: string }) => approveDevice(device, code),
  });
  const rejectMutation = useMutation({ mutationFn: (id: string) => rejectDevice(id) });
  const revokeMutation = useMutation({
    mutationFn: ({ id, compromise }: { id: string; compromise: boolean }) =>
      revokeDevice(id, compromise),
  });
  const queryClient = useQueryClient();
  const data = settingsQuery.data ?? {
    devices: [],
    sessions: [],
    pendingPins: [],
  };
  const refreshDevices = async () => {
    await queryClient.invalidateQueries({ queryKey: queryKeys.devicesRoot, refetchType: "none" });
    await settingsQuery.refetch({ throwOnError: true });
  };
  const notifications = {
    events: eventsQuery.data,
    error: eventsQuery.isError,
    retry: () => eventsQuery.refetch(),
  };
  return { data, refreshDevices, notifications, approveMutation, rejectMutation, revokeMutation };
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
      }, "未確定の端末承認を取り消しました。鍵を更新してください。"),
  }));
}

function matchesApproval(
  device: Device,
  request: ReturnType<typeof parseApprovalRequest>,
  userId?: string,
) {
  return (
    !!request &&
    request.userId === userId &&
    request.deviceId === device.id &&
    (device.status === "pending" || device.status === "approved")
  );
}

function sessionRowsFor(
  data: Awaited<ReturnType<typeof loadDeviceSettings>>,
  userId: string | undefined,
  perform: ReturnType<typeof useAsyncAction>["perform"],
  refreshDevices: () => Promise<void>,
) {
  const revokeSession = (managementId: string) =>
    perform(async () => {
      const store = userId ? runtime.requireStore(userId) : undefined;
      await reauthenticate(store);
      await api.v1.sessions.revokeOne(managementId);
      await refreshDevices();
    }, "セッションを終了しました");
  return data.sessions.map((session) => ({
    ...session,
    deviceName: data.devices.find((device) => device.id === session.deviceId)?.name,
    end: () => revokeSession(session.managementId),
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
  const [approvalInput, setApprovalInput] = useState("");
  const [confirmation, setConfirmation] = useState("");
  const { data, refreshDevices, notifications, approveMutation, rejectMutation, revokeMutation } =
    useDeviceSettingsQueries(userId, currentDeviceId);
  const changeApprovalInput = (event: ChangeEvent<HTMLTextAreaElement>) =>
    setApprovalInput(event.target.value);
  const clearApprovalInput = () => setApprovalInput("");
  const approved = data.devices.filter((device) => device.status === "approved");
  const lastApprovedId = approved.length === 1 ? approved[0].id : undefined;
  const request = parseApprovalRequest(approvalInput);
  const rows = data.devices.map((device) => {
    const lastApproved = device.id === lastApprovedId;
    const canApprove = matchesApproval(device, request, userId);
    const changeStatus = (compromise = false) =>
      perform(
        async () => {
          if (canApprove) {
            setConfirmation(await approveMutation.mutateAsync({ device, code: approvalInput }));
          } else {
            await revokeMutation.mutateAsync({ id: device.id, compromise });
          }
          if (device.id === currentDeviceId) {
            close();
            return;
          }
          await refreshDevices();
        },
        compromise
          ? "端末を失効しました。「セキュリティと復旧」で鍵を更新してください。"
          : "端末を更新しました",
        clearApprovalInput,
      );
    return {
      device,
      canApprove,
      canChangeStatus: canApprove || (!lastApproved && device.status !== "pending"),
      lastApproved,
      changeStatus: () => changeStatus(),
      incident:
        import.meta.env.DEV && device.status === "approved" && !canApprove && !lastApproved
          ? () => changeStatus(true)
          : undefined,
      rejectPending: () =>
        perform(
          async () => {
            await rejectMutation.mutateAsync(device.id);
            await refreshDevices();
          },
          "端末の承認を拒否しました",
          clearApprovalInput,
        ),
    };
  });
  return {
    localReject: pendingResolutionActions(data, perform, refreshDevices),
    currentDeviceId,
    data,
    approvalInput,
    confirmation,
    changeApprovalInput,
    ...createSessionActions({ perform, close }),
    rows,
    notifications,
    sessionRows: sessionRowsFor(data, userId, perform, refreshDevices),
  };
}

function DeviceRow({
  device,
  currentDeviceId,
  lastApproved,
  canApprove,
  canChangeStatus,
  changeStatus,
  incident,
  rejectPending,
}: {
  device: Device;
  currentDeviceId: string | undefined;
  lastApproved: boolean;
  canApprove: boolean;
  canChangeStatus: boolean;
  changeStatus: () => Promise<void>;
  incident?: () => Promise<void>;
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
          {lastApproved && " · 最後の承認済み端末"}
          {device.sessionCount ? ` · ${device.sessionCount}セッション` : ""}
          {PQ_REVIEW && device.status === "approved" && device.id !== currentDeviceId && (
            <>
              {" "}
              · {device.sessionCount === 0 && "再ログインが必要 · "}最終認証{" "}
              {formatDateTime(device.lastSeenAt)}
            </>
          )}
        </small>
      </div>
      {active && (
        <div className={styles.actionsCompact}>
          <Button
            label={device.status === "pending" || canApprove ? "承認" : "失効"}
            size="sm"
            disabled={!canChangeStatus}
            onClick={changeStatus}
          />
          {incident && (
            <Button label="侵害の疑いで失効" size="sm" variant="destructive" onClick={incident} />
          )}
          {device.status === "pending" && <Button label="拒否" size="sm" onClick={rejectPending} />}
        </div>
      )}
    </div>
  );
}

function hasOtherActiveDevice(devices: Device[], currentDeviceId?: string) {
  return devices.some(
    (device) =>
      device.id !== currentDeviceId &&
      (device.status === "pending" || device.status === "approved"),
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
    rows,
    sessionRows,
    notifications,
  } = useApprovedDevicesModel({ close, perform });
  return (
    <>
      <div className={styles.actions}>
        <Button
          label="今すぐ同期"
          icon={<Icon name="sync" />}
          disabled={!readyToSync}
          busy={busy}
          onClick={sync}
        />
        <Button label="クラウド同期を停止" busy={busy} onClick={endSession} />
      </div>
      <p>
        クラウド同期を停止しても、この端末で編集を続けられます（端末の承認も維持されます）。端末を失効すると、次回ログイン時に再承認が必要です。
      </p>
      <SectionHeading meta={`有効なセッション ${data.sessions.length}件`}>
        利用中の端末
      </SectionHeading>
      <ApprovalCamera />
      <UncertainApprovals hasPending={data.pendingPins.length > 0} actions={localReject} />
      {confirmation && <DeviceApprovalConfirmation confirmation={confirmation} />}
      {hasOtherActiveDevice(data.devices, currentDeviceId) && (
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
      {rows.map((row) => (
        <DeviceRow key={row.device.id} currentDeviceId={currentDeviceId} {...row} />
      ))}
      <DevicePairing />
      <PushNotificationSettings key={currentDeviceId} />
      <SectionHeading>セキュリティ通知</SectionHeading>
      <SecurityEvents {...notifications} />
      <PasskeySettings busy={busy} />
      <SectionHeading>アカウント</SectionHeading>
      <AccountDisplayNameForm disabled={busy} />
      <p>
        ログアウトすると保管庫を閉じて初回画面へ戻ります。この端末の暗号化データ・未同期の変更・端末の承認はアカウント別に保持されます。
      </p>
      <Button label="ログアウト（別アカウントへ切り替え）" busy={busy} onClick={signOut} />
      <Disclosure summary="全端末のセッション">
        <SessionRows sessions={sessionRows} busy={busy} />
        <p>すべての端末で同期を停止します。端末の承認は維持され、再接続にはパスキーが必要です。</p>
        <Button label="全端末の同期を停止" busy={busy} onClick={revokeAllSessions} />
      </Disclosure>
    </>
  );
}

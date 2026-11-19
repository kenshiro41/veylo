import { type ComponentProps, useEffect, useState } from "react";
import { type Device, sessionListSchema, deviceSchema } from "@veylo/shared";
import { Button } from "@astryxdesign/core/Button";
import { request } from "@veylo/api-client";
import {
  useVault,
  connect,
  checkApproval,
  syncNow,
  disconnect,
  addPasskey,
  reauthenticate,
  report,
} from "../application/vault.client";
import { Icon } from "./icon";
import { Field, Modal } from "./components.client";
import { useAsyncAction } from "./use-async-action";
import { deviceApprovalHashPrefix } from "./use-app-link";

async function loadDevices(signal?: AbortSignal) {
  return deviceSchema.array().parse(await request("/devices", undefined, "GET", signal));
}

async function loadDeviceSettings(signal?: AbortSignal) {
  const devices = await loadDevices(signal);
  const sessions = sessionListSchema.parse(await request("/sessions", undefined, "GET", signal));
  return { devices, sessionCount: sessions.length };
}

async function changeDevice(id: string, action: "approve" | "revoke") {
  await reauthenticate();
  await request(`/devices/${id}/${action}`, {});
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
  const connected = useVault((state) => state.session?.approved);
  const [target, setTarget] = useState<Device | null>();
  const { busy, message, perform } = useAsyncAction();
  useEffect(() => {
    if (!connected) return;
    const controller = new AbortController();
    loadDevices(controller.signal)
      .then((devices) => {
        if (!controller.signal.aborted)
          setTarget(
            devices.find((device) => device.status === "pending" && device.id === id) ?? null,
          );
        return;
      })
      .catch((error) => {
        if (!controller.signal.aborted) report(error);
      });
    return () => controller.abort();
  }, [id, connected]);
  const approve = () => perform(() => changeDevice(id, "approve"), "端末を承認しました");
  return { connected, target, busy, message, approve };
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
  const { connected, target, busy, message, approve } = useLinkedDeviceApproval(id);
  return (
    <Modal title="新しい端末の承認" close={close}>
      {!connected ? (
        <>
          <p>このアカウントの承認済み端末でログインしてください。</p>
          <Button label="端末管理を開く" onClick={devices} />
        </>
      ) : message ? (
        <output className="success">{message}</output>
      ) : target ? (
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
      ) : (
        <output>
          {target === null
            ? "このアカウントに該当する承認待ちの端末がありません。"
            : "承認対象の端末を確認しています…"}
        </output>
      )}
    </Modal>
  );
}

function useDeviceSettingsModel({ close }: { close: () => void }) {
  const cloud = useVault((state) => !!state.session);
  const approved = useVault((state) => state.session?.approved);
  const currentDeviceId = useVault((state) => state.session?.deviceId);
  const { busy, message, perform } = useAsyncAction();
  const [approvalId, setApprovalId] = useState("");
  const [data, setData] = useState<{ devices: Device[]; sessionCount: number }>({
    devices: [],
    sessionCount: 0,
  });
  useEffect(() => {
    if (!cloud || !approved) return;
    const controller = new AbortController();
    loadDeviceSettings(controller.signal)
      .then((candidateData) => {
        if (!controller.signal.aborted) setData(candidateData);
        return;
      })
      .catch((error) => {
        if (!controller.signal.aborted) report(error);
      });
    return () => controller.abort();
  }, [cloud, approved]);
  const handleClick = () => perform(() => connect("register"), "パスキーを登録しました");
  const handleClick2 = () => perform(() => connect("login"));
  const handleClick3 = () => perform(checkApproval);
  const handleClick4 = () => perform(disconnect);
  const handleClick5 = () => perform(syncNow, "同期を実行しました");
  const handleClick6 = () => perform(disconnect, "", close);
  const handleClick7 = () => perform(() => disconnect(true), "", close);
  const registerSpare = () => perform(addPasskey, "予備のパスキーを登録しました");
  const handleChange: NonNullable<ComponentProps<"input">["onChange"]> = (e) =>
    setApprovalId(e.target.value);
  const rows = data.devices.map((device) => {
    const handleClick8 = () =>
      perform(async () => {
        await changeDevice(device.id, device.status === "pending" ? "approve" : "revoke");
        setApprovalId("");
        if (device.id === currentDeviceId) await disconnect();
        else setData(await loadDeviceSettings());
      }, "端末を更新しました");
    return { device, handleClick8 };
  });
  return {
    cloud,
    busy,
    handleClick: handleClick,
    handleClick2: handleClick2,
    approved,
    currentDeviceId,
    handleClick3: handleClick3,
    handleClick4: handleClick4,
    handleClick5: handleClick5,
    handleClick6: handleClick6,
    handleClick7,
    registerSpare,
    data,
    approvalId,
    handleChange: handleChange,
    message,
    rows,
  };
}
export default function DeviceSettings({ close }: { close: () => void }) {
  const {
    cloud,
    busy,
    handleClick,
    handleClick2,
    approved,
    currentDeviceId,
    handleClick3,
    handleClick4,
    handleClick5,
    handleClick6,
    handleClick7,
    registerSpare,
    data,
    approvalId,
    handleChange,
    message,
    rows,
  } = useDeviceSettingsModel({ close });
  return (
    <>
      <div className="settings-banner">
        <Icon name="cloud" size={28} />
        <div>
          <h3>端末間同期</h3>
          <p>メモを暗号化して同期します。マスターパスワードは送信しません。</p>
        </div>
      </div>
      {!cloud ? (
        <div className="modal-actions">
          <Button
            label="パスキーを登録して同期"
            variant="primary"
            isLoading={busy}
            onClick={handleClick}
          />
          <Button label="パスキーでログイン" isLoading={busy} onClick={handleClick2} />
        </div>
      ) : !approved ? (
        <>
          <PendingDeviceApproval />
          <Button label="承認状態を確認" isLoading={busy} onClick={handleClick3} />
          <Button label="セッションを終了" isLoading={busy} onClick={handleClick4} />
        </>
      ) : (
        <ApprovedDevices
          handleClick5={handleClick5}
          handleClick6={handleClick6}
          busy={busy}
          handleClick7={handleClick7}
          registerSpare={registerSpare}
          data={data}
          approvalId={approvalId}
          handleChange={handleChange}
          rows={rows}
          currentDeviceId={currentDeviceId}
        />
      )}
      {message && <output className="success">{message}</output>}
    </>
  );
}
function ApprovedDevices({
  handleClick5,
  handleClick6,
  busy,
  handleClick7,
  registerSpare,
  data,
  approvalId,
  handleChange,
  rows,
  currentDeviceId,
}: {
  handleClick5: ReturnType<typeof useDeviceSettingsModel>["handleClick5"];
  handleClick6: ReturnType<typeof useDeviceSettingsModel>["handleClick6"];
  busy: ReturnType<typeof useDeviceSettingsModel>["busy"];
  handleClick7: ReturnType<typeof useDeviceSettingsModel>["handleClick7"];
  registerSpare: ReturnType<typeof useDeviceSettingsModel>["registerSpare"];
  data: ReturnType<typeof useDeviceSettingsModel>["data"];
  approvalId: ReturnType<typeof useDeviceSettingsModel>["approvalId"];
  handleChange: ReturnType<typeof useDeviceSettingsModel>["handleChange"];
  rows: ReturnType<typeof useDeviceSettingsModel>["rows"];
  currentDeviceId: ReturnType<typeof useDeviceSettingsModel>["currentDeviceId"];
}) {
  const readyToSync = useVault((state) => !state.pendingKeys);
  return (
    <>
      <div className="modal-actions">
        <Button
          label="今すぐ同期"
          icon={<Icon name="sync" />}
          isDisabled={!readyToSync}
          onClick={handleClick5}
        />
        <Button label="予備のパスキーを登録" isLoading={busy} onClick={registerSpare} />
        <Button label="セッションを終了" onClick={handleClick6} />
        <Button label="すべてのセッションを終了" isLoading={busy} onClick={handleClick7} />
      </div>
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
              onChange={handleChange}
              autoComplete="off"
              spellCheck={false}
            />
          </Field>
        </>
      )}
      {rows.map(({ device, handleClick8 }) => (
        <div className="device-row" key={device.id}>
          <span className="device-icon">
            <Icon name="shield" />
          </span>
          <div>
            <strong>{device.name}</strong>
            <small>
              {device.id === currentDeviceId && "この端末 · "}
              {device.id.slice(0, 8)} ·{" "}
              {device.status === "approved"
                ? "承認済み"
                : device.status === "pending"
                  ? "承認待ち"
                  : "失効済み"}
            </small>
          </div>
          {device.status !== "revoked" && (
            <Button
              label={device.status === "pending" ? "承認" : "失効"}
              size="sm"
              isDisabled={device.status === "pending" && approvalId.trim() !== device.id}
              onClick={handleClick8}
            />
          )}
        </div>
      ))}
    </>
  );
}

import { useEffect, useState } from "react";
import { Button } from "@astryxdesign/core/Button";
import { request } from "@veylo/api-client";
import { deviceSchema, type Device } from "@veylo/shared";
import {
  useVault,
  connect,
  checkApproval,
  syncNow,
  disconnect,
  reauthenticate,
  report,
} from "../application/vault.client";
import { Icon } from "./icon";
import { Field } from "./components.client";
import { useAsyncAction } from "./use-async-action";

async function loadDevices(signal?: AbortSignal) {
  const devices = deviceSchema.array().parse(await request("/devices", undefined, "GET", signal));
  const sessions = await request<unknown[]>("/sessions", undefined, "GET", signal);
  return { devices, sessionCount: sessions.length };
}

export default function DeviceSettings({ close }: { close: () => void }) {
  const cloud = useVault((state) => state.cloud);
  const approved = useVault((state) => state.approved);
  const currentDeviceId = useVault((state) => state.deviceId);
  const { busy, message, perform } = useAsyncAction();
  const [approvalId, setApprovalId] = useState("");
  const [data, setData] = useState<{ devices: Device[]; sessionCount: number }>({
    devices: [],
    sessionCount: 0,
  });
  useEffect(() => {
    if (!cloud || !approved) return;
    const controller = new AbortController();
    void loadDevices(controller.signal)
      .then((data) => {
        if (!controller.signal.aborted) setData(data);
      })
      .catch((error) => {
        if (!controller.signal.aborted) report(error);
      });
    return () => controller.abort();
  }, [cloud, approved]);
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
            onClick={() => void perform(() => connect("register"), "パスキーを登録しました")}
          />
          <Button
            label="パスキーでログイン"
            isLoading={busy}
            onClick={() => void perform(() => connect("login"))}
          />
        </div>
      ) : !approved ? (
        <>
          <p className="notice">既存の端末からこのブラウザを承認してください。</p>
          <Field label="この端末の承認ID">
            <input readOnly value={currentDeviceId ?? ""} />
          </Field>
          <Button
            label="承認状態を確認"
            isLoading={busy}
            onClick={() => void perform(checkApproval)}
          />
          <Button
            label="セッションを終了"
            isLoading={busy}
            onClick={() => void perform(disconnect)}
          />
        </>
      ) : (
        <>
          <div className="modal-actions">
            <Button
              label="今すぐ同期"
              icon={<Icon name="sync" />}
              onClick={() => void perform(syncNow, "同期を実行しました")}
            />
            <Button label="セッションを終了" onClick={() => void perform(disconnect, "", close)} />
            <Button
              label="すべてのセッションを終了"
              isLoading={busy}
              onClick={() => void perform(() => disconnect(true), "", close)}
            />
          </div>
          <p>
            セッションの終了は端末の承認を保持します。端末を失効すると、再ログイン後に再承認が必要です。
          </p>
          <h3 className="settings-heading">
            登録端末 <small>{data.sessionCount}個の有効なセッション</small>
          </h3>
          {data.devices.some((device) => device.status === "pending") && (
            <>
              <p>
                新しい端末に表示された承認IDを入力してください。一致する端末だけを承認できます。
              </p>
              <Field label="新しい端末の承認ID">
                <input
                  value={approvalId}
                  onChange={(e) => setApprovalId(e.target.value)}
                  autoComplete="off"
                  spellCheck={false}
                />
              </Field>
            </>
          )}
          {data.devices.map((device) => (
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
                  onClick={() =>
                    void perform(async () => {
                      await reauthenticate();
                      await request(
                        `/devices/${device.id}/${device.status === "pending" ? "approve" : "revoke"}`,
                        {},
                      );
                      setApprovalId("");
                      if (device.id === currentDeviceId) await disconnect();
                      else setData(await loadDevices());
                    }, "端末を更新しました")
                  }
                />
              )}
            </div>
          ))}
        </>
      )}
      {message && (
        <p role="status" className="success">
          {message}
        </p>
      )}
    </>
  );
}

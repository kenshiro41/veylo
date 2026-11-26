import { Button } from "@astryxdesign/core/Button";
import { type SubmitEvent, type ComponentProps, useState } from "react";
import {
  type RotationRecipients,
  rotationRecipients,
} from "@/application/devices/device-rotation.client";
import {
  AUTO_LOCK_MINUTES,
  parseAutoLockMinutes,
  writeAutoLockMinutes,
} from "@/application/lifecycle/auto-lock.client";
import {
  useVault,
  updatePassword,
  backup,
  rotate,
  isWorkspaceReadOnly,
} from "@/application/vault.client";
import { Modal, Field } from "@/ui/components.client";
import DeviceSettings from "@/ui/devices/devices.client";
import { useAsyncAction } from "@/ui/hooks/use-async-action";
import { useAutoLockMinutes } from "@/ui/hooks/use-auto-lock";
import { Icon } from "@/ui/icon";
import { type Panel } from "@/ui/panel";
import WorkspaceSettings from "@/ui/workspaces/workspace-settings.client";
import { formatVerificationCode } from "@veylo/shared";
import { version as appVersion } from "../../../../../package.json";
function useSettingsPanelModel({
  initialSection,
  close,
  open,
}: {
  initialSection: string;
  close: () => void;
  open: (panel: Panel) => void;
}) {
  const [section, setSection] = useState(initialSection);
  const openDevices = () => setSection("devices");
  const rows = [
    ["devices", "アカウントと端末"],
    ["security", "セキュリティと復旧"],
    ["general", "データとバックアップ"],
    ["workspaces", "ワークスペース"],
  ].map(([id, label]) => {
    const handleClick = () => setSection(id);
    return { id, handleClick, label };
  });
  return { close, setSection, section, openDevices, open, rows };
}
export default function SettingsPanel({
  initialSection,
  close,
  open,
}: {
  initialSection: string;
  close: () => void;
  open: (panel: Panel) => void;
}) {
  const { section, openDevices, rows } = useSettingsPanelModel({ initialSection, close, open });
  return (
    <Modal title="設定とセキュリティ" close={close}>
      <div className="settings-tabs">
        {rows.map(({ id, handleClick, label }) => (
          <button
            type="button"
            key={id}
            className={section === id ? "selected" : ""}
            onClick={handleClick}
          >
            {label}
          </button>
        ))}
      </div>
      {section === "workspaces" ? (
        <WorkspaceSettings devices={openDevices} />
      ) : section === "devices" ? (
        <DeviceSettings close={close} />
      ) : section === "general" ? (
        <GeneralSettings open={open} />
      ) : (
        <SecuritySettings />
      )}
    </Modal>
  );
}
function useGeneralSettingsModel({ open }: { open: (panel: Panel) => void }) {
  const [password, setPassword] = useState("");
  const [recoverySelected, setRecovery] = useState(false);
  const passkeyVault = useVault((state) => !!state.bundle?.passkeyAccess);
  const recovery = passkeyVault || recoverySelected;
  const { busy, message, perform } = useAsyncAction();
  const handleClick2 = () => open("import");
  const restoreBackup = () => open("restore");
  const handleSubmit = (e: SubmitEvent<HTMLFormElement>) => {
    e.preventDefault();
    return perform(
      () => backup(password, recovery),
      "暗号化バックアップを保存しました",
      (text) => {
        const url = URL.createObjectURL(new Blob([text], { type: "application/json" }));
        const a = document.createElement("a");
        a.href = url;
        a.download = `veylo-${new Date().toISOString().slice(0, 10)}.veylo`;
        a.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
        setPassword("");
      },
    );
  };
  const handleChange: NonNullable<ComponentProps<"input">["onChange"]> = (e) =>
    setPassword(e.target.value);
  const changeRecovery: NonNullable<ComponentProps<"input">["onChange"]> = (e) => {
    setRecovery(e.target.checked);
    setPassword("");
  };
  return {
    handleClick2: handleClick2,
    handleSubmit: handleSubmit,
    password,
    recovery,
    changeRecovery,
    passkeyVault,
    restoreBackup,
    handleChange: handleChange,
    busy,
    message,
  };
}
function GeneralSettings({ open }: { open: (panel: Panel) => void }) {
  const {
    handleClick2,
    handleSubmit,
    password,
    handleChange,
    recovery,
    changeRecovery,
    passkeyVault,
    restoreBackup,
    busy,
    message,
  } = useGeneralSettingsModel({ open });
  const readOnly = useVault(isWorkspaceReadOnly);
  return (
    <>
      <h3 className="settings-heading">インポート</h3>
      <Button label="Notionからインポート" isDisabled={readOnly} onClick={handleClick2} />
      <h3 className="settings-heading">暗号化バックアップ</h3>
      <Button label="バックアップから復元" onClick={restoreBackup} />
      <form onSubmit={handleSubmit}>
        <Field label={recovery ? "復旧キーで確認" : "マスターパスワードで確認"}>
          <input
            type="password"
            autoComplete={recovery ? "off" : "current-password"}
            required
            value={password}
            onChange={handleChange}
            disabled={busy}
          />
        </Field>
        {!passkeyVault && (
          <label className="checkbox">
            <input type="checkbox" checked={recovery} onChange={changeRecovery} disabled={busy} />
            復旧キーを使う
          </label>
        )}
        <Button
          label="バックアップを書き出す"
          icon={<Icon name="download" />}
          type="submit"
          isLoading={busy}
        />
      </form>
      {message && <output className="success">{message}</output>}
      <p>Veylo {appVersion}</p>
    </>
  );
}
const changeAutoLock: NonNullable<ComponentProps<"select">["onChange"]> = (event) => {
  writeAutoLockMinutes(parseAutoLockMinutes(event.target.value));
};
function useSecuritySettingsModel() {
  const action = useAsyncAction();
  const autoLockMinutes = useAutoLockMinutes();
  return { action, autoLockMinutes };
}
function SecuritySettings() {
  const { action, autoLockMinutes } = useSecuritySettingsModel();
  const passkeyVault = useVault((state) => !!state.bundle?.passkeyAccess);
  return (
    <>
      <div className="settings-banner">
        <Icon name="shield" size={28} />
        <div>
          <h3>自動ロック</h3>
          <Field label="自動ロックまでの時間">
            <select value={autoLockMinutes} onChange={changeAutoLock}>
              {AUTO_LOCK_MINUTES.map((minutes) => (
                <option key={minutes} value={minutes}>
                  {minutes}分
                </option>
              ))}
            </select>
          </Field>
        </div>
      </div>
      {passkeyVault ? (
        <p>復旧キーと、暗号化バックアップを安全な場所に保管してください。</p>
      ) : (
        <PasswordSettings {...action} />
      )}
      <details className="gate-options">
        <summary>詳細設定</summary>
        <RotationSettings {...action} />
      </details>
      {action.message && <output className="success">{action.message}</output>}
    </>
  );
}
function usePasswordSettingsModel({
  busy,
  perform,
}: Pick<ReturnType<typeof useAsyncAction>, "busy" | "perform">) {
  const [password, setPassword] = useState("");
  const [next, setNext] = useState("");
  const [recovery, setRecovery] = useState(false);
  const clearInputs = () => {
    setPassword("");
    setNext("");
  };
  const handleSubmit2 = (e: SubmitEvent<HTMLFormElement>) => {
    e.preventDefault();
    return perform(
      () => updatePassword(password, next, recovery),
      "パスワードを変更しました",
      clearInputs,
    );
  };
  const handleChange2: NonNullable<ComponentProps<"input">["onChange"]> = (e) =>
    setPassword(e.target.value);
  const handleChange3: NonNullable<ComponentProps<"input">["onChange"]> = (e) =>
    setRecovery(e.target.checked);
  const handleChange4: NonNullable<ComponentProps<"input">["onChange"]> = (e) =>
    setNext(e.target.value);
  return {
    handleSubmit2: handleSubmit2,
    recovery,
    password,
    handleChange2: handleChange2,
    handleChange3: handleChange3,
    next,
    handleChange4: handleChange4,
    busy,
  };
}
function PasswordSettings({
  busy,
  perform,
}: Pick<ReturnType<typeof useAsyncAction>, "busy" | "perform">) {
  const { handleSubmit2, recovery, password, handleChange2, handleChange3, next, handleChange4 } =
    usePasswordSettingsModel({ busy, perform });
  return (
    <>
      <h3 className="settings-heading">マスターパスワードの変更</h3>
      <p>
        複数の無関係な単語を組み合わせるか、パスワード生成機能を使って設定してください。
        復旧キーを使って変更することもできます。
      </p>
      <form onSubmit={handleSubmit2}>
        <Field label={recovery ? "復旧キー" : "現在のマスターパスワード"}>
          <input type="password" required value={password} onChange={handleChange2} />
        </Field>
        <label className="checkbox">
          <input type="checkbox" checked={recovery} onChange={handleChange3} />
          復旧キーで変更する
        </label>
        <Field label="新しいマスターパスワード（12文字以上）">
          <input
            type="password"
            required
            minLength={12}
            value={next}
            onChange={handleChange4}
            autoComplete="new-password"
          />
        </Field>
        <Button label="パスワードを変更" variant="primary" type="submit" isLoading={busy} />
      </form>
    </>
  );
}
function useRotationSettingsModel({
  busy,
  perform,
}: Pick<ReturnType<typeof useAsyncAction>, "busy" | "perform">) {
  const bundle = useVault((state) => state.bundle);
  const [password, setPassword] = useState("");
  const [recoveryKey, setRecoveryKey] = useState("");
  const [confirmation, setConfirmation] = useState<RotationRecipients>();
  const reviewRecipients = () => perform(rotationRecipients, "", setConfirmation);
  const handleChange5: NonNullable<ComponentProps<"input">["onChange"]> = (e) =>
    setPassword(e.target.value);
  const handleChange6: NonNullable<ComponentProps<"input">["onChange"]> = (e) =>
    setRecoveryKey(e.target.value);
  const clearInputs = () => {
    setPassword("");
    setRecoveryKey("");
  };
  const rotations = bundle?.vaults
    .filter((vault) => vault.kind === "notes")
    .map((vault) => ({
      id: vault.id,
      submit: () => {
        setConfirmation(undefined);
        return perform(
          () => rotate(vault.id, password, recoveryKey, confirmation),
          "鍵を更新しました",
          clearInputs,
        );
      },
    }));
  return {
    rotations,
    password,
    handleChange5: handleChange5,
    recoveryKey,
    handleChange6: handleChange6,
    bundle,
    confirmation,
    reviewRecipients,
    perform,
    setPassword,
    setRecoveryKey,
    busy,
  };
}
function RotationSettings({
  busy,
  perform,
}: Pick<ReturnType<typeof useAsyncAction>, "busy" | "perform">) {
  const {
    password,
    handleChange5,
    recoveryKey,
    handleChange6,
    rotations,
    bundle,
    confirmation,
    reviewRecipients,
  } = useRotationSettingsModel({ busy, perform });
  return (
    <>
      <h3 className="settings-heading">個人保管庫の鍵をローテーション</h3>
      <p>新しい鍵で再暗号化します。変更履歴のために過去の鍵は保持します。</p>
      {!bundle?.passkeyAccess && (
        <Field label="マスターパスワード">
          <input type="password" value={password} onChange={handleChange5} />
        </Field>
      )}
      <Field label="復旧キー">
        <input type="password" value={recoveryKey} onChange={handleChange6} />
      </Field>
      {bundle?.passkeyAccess && !confirmation && (
        <Button label="配布先を確認" isLoading={busy} onClick={reviewRecipients} />
      )}
      {confirmation && (
        <>
          <p>次の端末に新しい保管庫の鍵を配布します。</p>
          <ul>
            {confirmation.recipients.map(({ id, keyFingerprint }) => (
              <li key={id}>
                {id === confirmation.deviceId && "この端末 · "}
                {formatVerificationCode(keyFingerprint)}
              </li>
            ))}
          </ul>
        </>
      )}
      <div className="modal-actions">
        {rotations?.map(({ id, submit }) => (
          <Button
            key={id}
            label="メモの鍵を更新"
            isDisabled={Boolean(bundle?.passkeyAccess && !confirmation)}
            isLoading={busy}
            onClick={submit}
          />
        ))}
      </div>
    </>
  );
}

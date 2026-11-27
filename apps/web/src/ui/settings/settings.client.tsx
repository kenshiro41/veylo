import { Button } from "@astryxdesign/core/Button";
import { type SubmitEvent, type ComponentProps, useEffect, useState } from "react";
import { BACKUP_LIMIT_MIB } from "@/application/backup/backup.client";
import {
  AUTO_LOCK_MINUTES,
  parseAutoLockMinutes,
  writeAutoLockMinutes,
} from "@/application/lifecycle/auto-lock.client";
import {
  useVault,
  updatePassword,
  backup,
  deleteLocalData,
  estimateLocalBackupSize,
  isWorkspaceReadOnly,
} from "@/application/vault.client";
import { Modal, Field } from "@/ui/components.client";
import DeviceSettings from "@/ui/devices/devices.client";
import { useAsyncAction } from "@/ui/hooks/use-async-action";
import { useAutoLockMinutes } from "@/ui/hooks/use-auto-lock";
import { Icon } from "@/ui/icon";
import { type Panel } from "@/ui/panel";
import { RevocationRotationNotice, RotationSettings } from "@/ui/settings/rotation-settings.client";
import WorkspaceSettings from "@/ui/workspaces/workspace-settings.client";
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
  const reviewRotation = () => open("rotation");
  const rows = [
    ["devices", "アカウントと端末"],
    ["security", "セキュリティと復旧"],
    ["general", "データとバックアップ"],
    ["workspaces", "ワークスペース"],
  ].map(([id, label]) => {
    const handleClick = () => setSection(id);
    return { id, handleClick, label };
  });
  return { close, setSection, section, openDevices, open, reviewRotation, rows };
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
  const { section, openDevices, reviewRotation, rows } = useSettingsPanelModel({
    initialSection,
    close,
    open,
  });
  return (
    <Modal title="設定とセキュリティ" close={close}>
      <div className="settings-tabs" role="tablist" aria-label="設定セクション">
        {rows.map(({ id, handleClick, label }) => (
          <button
            type="button"
            role="tab"
            id={`settings-tab-${id}`}
            aria-selected={section === id}
            aria-controls={`settings-panel-${id}`}
            key={id}
            className={section === id ? "selected" : ""}
            onClick={handleClick}
          >
            {label}
          </button>
        ))}
      </div>
      <div
        role="tabpanel"
        id={`settings-panel-${section}`}
        aria-labelledby={`settings-tab-${section}`}
      >
        {section === "workspaces" ? (
          <WorkspaceSettings devices={openDevices} />
        ) : section === "devices" ? (
          <>
            <RevocationRotationNotice onReview={reviewRotation} />
            <DeviceSettings close={close} />
          </>
        ) : section === "general" ? (
          <GeneralSettings open={open} close={close} />
        ) : (
          <SecuritySettings />
        )}
      </div>
    </Modal>
  );
}

function useGeneralSettingsModel({
  open,
  close,
}: {
  open: (panel: Panel) => void;
  close: () => void;
}) {
  const [password, setPassword] = useState("");
  const [recoverySelected, setRecovery] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const passkeyVault = useVault((state) => !!state.bundle?.passkeyAccess);
  const recovery = passkeyVault || recoverySelected;
  const { busy, message, perform } = useAsyncAction();
  const handleClick2 = () => open("import");
  const restoreBackup = () => open("restore");
  const startDelete = () => setConfirmDelete(true);
  const cancelDelete = () => setConfirmDelete(false);
  const confirmDeleteLocal = () => perform(deleteLocalData, "", close);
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
    confirmDelete,
    startDelete,
    cancelDelete,
    confirmDeleteLocal,
    handleChange: handleChange,
    busy,
    message,
  };
}
function GeneralSettings({ open, close }: { open: (panel: Panel) => void; close: () => void }) {
  const {
    handleClick2,
    handleSubmit,
    password,
    handleChange,
    recovery,
    changeRecovery,
    passkeyVault,
    restoreBackup,
    confirmDelete,
    startDelete,
    cancelDelete,
    confirmDeleteLocal,
    busy,
    message,
  } = useGeneralSettingsModel({ open, close });
  const readOnly = useVault(isWorkspaceReadOnly);
  return (
    <>
      <h3 className="settings-heading">インポート</h3>
      <Button label="Notionからインポート" isDisabled={readOnly} onClick={handleClick2} />
      <h3 className="settings-heading">暗号化バックアップ</h3>
      <Button label="バックアップから復元" onClick={restoreBackup} />
      <BackupSizeEstimate />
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
      <h3 className="settings-heading">この端末のデータ</h3>
      {!confirmDelete ? (
        <Button label="この端末のデータを削除" isDisabled={busy} onClick={startDelete} />
      ) : (
        <div className="modal-actions">
          <Button
            label="削除を確定"
            variant="primary"
            isLoading={busy}
            onClick={confirmDeleteLocal}
          />
          <Button label="キャンセル" isDisabled={busy} onClick={cancelDelete} />
        </div>
      )}
      {message && <output className="success">{message}</output>}
      <p>Veylo {appVersion}</p>
    </>
  );
}
function BackupSizeEstimate() {
  const [backupMiB, setBackupMiB] = useState<number | null>();
  useEffect(() => {
    let active = true;
    const applyEstimate = (miB: number | null) => {
      if (active) setBackupMiB(miB);
    };
    estimateLocalBackupSize().then(
      (bytes) => applyEstimate(bytes / (1024 * 1024)),
      () => applyEstimate(null),
    );
    return () => {
      active = false;
    };
  }, []);
  return (
    <p>
      <output>
        {backupMiB === null && "容量を見積もれませんでした · "}
        {typeof backupMiB === "number" && `端末内の暗号文 約 ${backupMiB.toFixed(1)} MiB · `}
        書き出し上限 {BACKUP_LIMIT_MIB} MiB
        {typeof backupMiB === "number" && backupMiB > BACKUP_LIMIT_MIB && "（概算で上限超過）"}
      </output>
    </p>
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

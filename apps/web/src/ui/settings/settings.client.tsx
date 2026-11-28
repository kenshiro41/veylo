import { type SubmitEvent, type ComponentProps, useEffect, useState } from "react";
import { BACKUP_LIMIT_MIB } from "@/application/backup/backup.client";
import {
  AUTO_LOCK_MINUTES,
  parseAutoLockMinutes,
  writeAutoLockMinutes,
} from "@/application/lifecycle/auto-lock.client";
import {
  useVault,
  backup,
  deleteLocalData,
  estimateLocalBackupSize,
  isWorkspaceReadOnly,
} from "@/application/vault.client";
import DeviceSettings from "@/ui/devices/devices.client";
import { useAsyncAction } from "@/ui/hooks/use-async-action";
import { useAutoLockMinutes } from "@/ui/hooks/use-auto-lock";
import { type Panel } from "@/ui/panel";
import { Button } from "@/ui/primitives/button.client";
import { Field } from "@/ui/primitives/field.client";
import { Icon } from "@/ui/primitives/icon";
import { RevocationRotationNotice, RotationSettings } from "@/ui/settings/rotation-settings.client";
import { Modal } from "@/ui/vault-dialog.client";
import WorkspaceSettings from "@/ui/workspaces/workspace-settings.client";
import { version as appVersion } from "../../../../../package.json";
import surface from "@/ui/primitives/surface.module.css";
import styles from "@/ui/settings/settings.module.css";
const settingsSections = [
  ["devices", "アカウントと端末"],
  ["security", "セキュリティと復旧"],
  ["general", "データとバックアップ"],
  ["workspaces", "ワークスペース"],
] as const;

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
  const activeSection = settingsSections.some(([id]) => id === section) ? section : "security";
  const openDevices = () => setSection("devices");
  const reviewRotation = () => open("rotation");
  const rows = settingsSections.map(([id, label], index) => {
    const handleClick = () => setSection(id);
    const handleKeyDown: ComponentProps<"button">["onKeyDown"] = (event) => {
      const nextIndex =
        event.key === "ArrowRight"
          ? (index + 1) % settingsSections.length
          : event.key === "ArrowLeft"
            ? (index - 1 + settingsSections.length) % settingsSections.length
            : event.key === "Home"
              ? 0
              : event.key === "End"
                ? settingsSections.length - 1
                : -1;
      if (nextIndex < 0) return;
      event.preventDefault();
      setSection(settingsSections[nextIndex][0]);
      event.currentTarget.parentElement
        ?.querySelectorAll<HTMLButtonElement>('[role="tab"]')
        .item(nextIndex)
        .focus();
    };
    return { id, handleClick, handleKeyDown, label };
  });
  return { close, setSection, section: activeSection, openDevices, open, reviewRotation, rows };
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
      <div className={styles.tabs} role="tablist" aria-label="設定セクション">
        {rows.map(({ id, handleClick, handleKeyDown, label }) => {
          const selected = section === id;
          return (
            <button
              type="button"
              role="tab"
              id={`settings-tab-${id}`}
              aria-selected={selected}
              aria-controls={`settings-panel-${id}`}
              tabIndex={selected ? 0 : -1}
              key={id}
              className={selected ? `${styles.tab} ${styles.tabSelected}` : styles.tab}
              onClick={handleClick}
              onKeyDown={handleKeyDown}
            >
              {label}
            </button>
          );
        })}
      </div>
      {rows.map(({ id }) => (
        <div
          key={id}
          role="tabpanel"
          id={`settings-panel-${id}`}
          aria-labelledby={`settings-tab-${id}`}
          hidden={section !== id}
        >
          {section === id &&
            (id === "workspaces" ? (
              <WorkspaceSettings devices={openDevices} />
            ) : id === "devices" ? (
              <>
                <RevocationRotationNotice onReview={reviewRotation} />
                <DeviceSettings close={close} />
              </>
            ) : id === "general" ? (
              <GeneralSettings open={open} close={close} />
            ) : (
              <SecuritySettings />
            ))}
        </div>
      ))}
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
  const [recoveryKey, setRecoveryKey] = useState("");
  const [confirmDelete, setConfirmDelete] = useState(false);
  const { busy, message, perform } = useAsyncAction();
  const handleClick2 = () => open("import");
  const restoreBackup = () => open("restore");
  const startDelete = () => setConfirmDelete(true);
  const cancelDelete = () => setConfirmDelete(false);
  const confirmDeleteLocal = () => perform(deleteLocalData, "", close);
  const handleSubmit = (e: SubmitEvent<HTMLFormElement>) => {
    e.preventDefault();
    return perform(
      () => backup(recoveryKey),
      "暗号化バックアップを保存しました",
      (text) => {
        const url = URL.createObjectURL(new Blob([text], { type: "application/json" }));
        const a = document.createElement("a");
        a.href = url;
        a.download = `veylo-${new Date().toISOString().slice(0, 10)}.veylo`;
        a.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
        setRecoveryKey("");
      },
    );
  };
  const handleChange: NonNullable<ComponentProps<"input">["onChange"]> = (e) =>
    setRecoveryKey(e.target.value);
  return {
    handleClick2,
    handleSubmit,
    recoveryKey,
    restoreBackup,
    confirmDelete,
    startDelete,
    cancelDelete,
    confirmDeleteLocal,
    handleChange,
    busy,
    message,
  };
}
function GeneralSettings({ open, close }: { open: (panel: Panel) => void; close: () => void }) {
  const {
    handleClick2,
    handleSubmit,
    recoveryKey,
    handleChange,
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
      <h3 className={`${surface.sectionHeading} ${surface.sectionHeadingFirst}`}>インポート</h3>
      <Button label="Notionからインポート" disabled={readOnly} onClick={handleClick2} />
      <h3 className={surface.sectionHeading}>暗号化バックアップ</h3>
      <Button label="バックアップから復元" onClick={restoreBackup} />
      <BackupSizeEstimate />
      <form onSubmit={handleSubmit}>
        <Field label="復旧キーで確認">
          <input
            type="password"
            autoComplete="off"
            required
            value={recoveryKey}
            onChange={handleChange}
            disabled={busy}
          />
        </Field>
        <Button
          label="バックアップを書き出す"
          icon={<Icon name="download" />}
          type="submit"
          busy={busy}
        />
      </form>
      <h3 className={surface.sectionHeading}>この端末のデータ</h3>
      {!confirmDelete ? (
        <Button label="この端末のデータを削除" disabled={busy} onClick={startDelete} />
      ) : (
        <div className={surface.actions}>
          <Button
            label="削除を確定"
            variant="destructive"
            busy={busy}
            onClick={confirmDeleteLocal}
          />
          <Button label="キャンセル" disabled={busy} onClick={cancelDelete} />
        </div>
      )}
      {message && <output className={surface.success}>{message}</output>}
      <div className={styles.version}>Veylo {appVersion}</div>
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
    <div className={styles.estimate}>
      <output>
        {backupMiB === null && "容量を見積もれませんでした · "}
        {typeof backupMiB === "number" && `端末内の暗号文 約 ${backupMiB.toFixed(1)} MiB · `}
        書き出し上限 {BACKUP_LIMIT_MIB} MiB
        {typeof backupMiB === "number" && backupMiB > BACKUP_LIMIT_MIB && "（概算で上限超過）"}
      </output>
    </div>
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
  return (
    <>
      <div className={surface.banner}>
        <span className={surface.bannerIcon} aria-hidden="true">
          <Icon name="shield" size={24} />
        </span>
        <div className={surface.bannerBody}>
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
      <p>復旧キーと、暗号化バックアップを安全な場所に保管してください。</p>
      <details className={surface.disclosure}>
        <summary>詳細設定</summary>
        <RotationSettings {...action} />
      </details>
      {action.message && <output className={surface.success}>{action.message}</output>}
    </>
  );
}

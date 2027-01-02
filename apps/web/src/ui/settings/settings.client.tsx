import { Tab, TabList, TabPanel, TabProvider, useStoreState, useTabStore } from "@ariakit/react";
import { type SubmitEvent, type ComponentProps, useEffect, useState } from "react";
import { BACKUP_LIMIT_MIB } from "@/application/backup/backup.client";
import {
  AUTO_LOCK_MINUTES,
  parseAutoLockMinutes,
  writeAutoLockMinutes,
} from "@/application/lifecycle/auto-lock.client";
import {
  switchWorkspace,
  useVault,
  backup,
  deleteLocalData,
  estimateLocalBackupSize,
  isWorkspaceReadOnly,
} from "@/application/vault.client";
import { SettingsUpdateAction } from "@/ui/app-update-banner.client";
import DeviceSettings from "@/ui/devices/devices.client";
import { RecoverySettings } from "@/ui/devices/passkeys-section.client";
import { selectPersonalShareVaultId, selectShareVaultId } from "@/ui/editor/share-dialog.client";
import { useAsyncAction } from "@/ui/hooks/use-async-action";
import { useAutoLockMinutes } from "@/ui/hooks/use-auto-lock";
import { type Panel, type PanelFocus } from "@/ui/panel";
import { Banner } from "@/ui/primitives/banner.client";
import { Button } from "@/ui/primitives/button.client";
import { Disclosure } from "@/ui/primitives/disclosure.client";
import { Field } from "@/ui/primitives/field.client";
import { Icon } from "@/ui/primitives/icon";
import { Notice } from "@/ui/primitives/notice.client";
import { SectionHeading } from "@/ui/primitives/section-heading.client";
import { RecoveryKeyField } from "@/ui/recovery-key-field.client";
import { AccountErasureSettings } from "@/ui/settings/account-erasure.client";
import { CompromiseSettings } from "@/ui/settings/compromise-settings.client";
import { RevocationRotationNotice, RotationSettings } from "@/ui/settings/rotation-settings.client";
import { SettingsInstallAction } from "@/ui/settings/settings-install.client";
import { StorageSettings } from "@/ui/settings/storage-settings.client";
import { Modal } from "@/ui/vault-dialog.client";
import { SidebarWidthSetting } from "@/ui/workspaces/sidebar-resize.client";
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

function useSettingsPanelModel(initialSection: string, open: (panel: Panel) => void) {
  const section = settingsSections.some(([id]) => id === initialSection)
    ? initialSection
    : "security";
  const tabs = useTabStore({
    defaultSelectedId: `settings-tab-${section}`,
    focusLoop: true,
    selectOnMove: true,
  });
  const selectedId = useStoreState(tabs, "selectedId");
  const openDevices = () => tabs.select("settings-tab-devices");
  const reviewRotation = () => open("rotation");
  return { tabs, selectedId, openDevices, reviewRotation };
}

export default function SettingsPanel({
  initialSection,
  close,
  open,
  finalFocus,
}: {
  initialSection: string;
  close: () => void;
  open: (panel: Panel) => void;
  finalFocus?: PanelFocus;
}) {
  const { tabs, selectedId, openDevices, reviewRotation } = useSettingsPanelModel(
    initialSection,
    open,
  );
  return (
    <Modal title="設定とセキュリティ" close={close} finalFocus={finalFocus}>
      <TabProvider store={tabs}>
        <TabList className={styles.tabs} aria-label="設定セクション">
          {settingsSections.map(([id, label]) => (
            <Tab key={id} id={`settings-tab-${id}`} className={styles.tab}>
              {label}
            </Tab>
          ))}
        </TabList>
        {settingsSections.map(([id]) => (
          <TabPanel key={id} id={`settings-panel-${id}`} tabId={`settings-tab-${id}`}>
            {selectedId === `settings-tab-${id}` &&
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
                <SecuritySettings open={open} />
              ))}
          </TabPanel>
        ))}
      </TabProvider>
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
  const openImport = () => open("import");
  const restoreBackup = () => open("restore");
  const startDelete = () => setConfirmDelete(true);
  const cancelDelete = () => setConfirmDelete(false);
  const confirmDeleteLocal = () => perform(deleteLocalData, "", close);
  const handleSubmit = (e: SubmitEvent<HTMLFormElement>) => {
    e.preventDefault();
    return perform(
      () => backup(recoveryKey),
      ({ skippedAttachments }) =>
        skippedAttachments > 0
          ? `一部の添付ファイル（${skippedAttachments}件）を除き暗号化バックアップのダウンロードを開始しました`
          : "暗号化バックアップのダウンロードを開始しました",
      ({ text }) => {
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
    openImport,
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
    openImport,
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
      <SectionHeading first>インポート</SectionHeading>
      <Button
        label="Markdown・Obsidian・Notionからインポート"
        disabled={readOnly}
        onClick={openImport}
      />
      <SectionHeading>暗号化バックアップ</SectionHeading>
      <Button label="バックアップから復元" onClick={restoreBackup} />
      <BackupSizeEstimate />
      <form onSubmit={handleSubmit}>
        <RecoveryKeyField
          label="復旧キーで確認"
          required
          value={recoveryKey}
          onChange={handleChange}
          disabled={busy}
        />
        <Button
          label="バックアップを書き出す"
          icon={<Icon name="download" />}
          type="submit"
          busy={busy}
        />
      </form>
      <StorageSettings />
      <AccountErasureSettings />
      <SidebarWidthSetting />
      <SectionHeading>この端末のデータ</SectionHeading>
      {!confirmDelete ? (
        <Button label="この端末のデータを削除" disabled={busy} onClick={startDelete} />
      ) : (
        <>
          <p>
            このアカウントの端末内データのみを削除します。同期済みのクラウドデータは残りますが、未同期の変更は失われます。
          </p>
          <div className={surface.actions}>
            <Button
              label="削除を確定"
              variant="destructive"
              busy={busy}
              onClick={confirmDeleteLocal}
            />
            <Button label="キャンセル" disabled={busy} onClick={cancelDelete} />
          </div>
        </>
      )}
      {message && <Notice variant="success">{message}</Notice>}
      <SettingsInstallAction />
      <SettingsUpdateAction />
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
        {typeof backupMiB === "number" &&
          `このアカウントの端末内の暗号文 約 ${backupMiB.toFixed(1)} MiB · `}
        書き出し上限 {BACKUP_LIMIT_MIB} MiB
        {typeof backupMiB === "number" && backupMiB > BACKUP_LIMIT_MIB && "（概算で上限超過）"}
      </output>
    </div>
  );
}
const changeAutoLock: NonNullable<ComponentProps<"select">["onChange"]> = (event) => {
  writeAutoLockMinutes(parseAutoLockMinutes(event.target.value));
};
function useSecuritySettingsModel(open: (panel: Panel) => void) {
  const action = useAsyncAction();
  const autoLockMinutes = useAutoLockMinutes();
  const personal = useVault(selectPersonalShareVaultId);
  const current = useVault(selectShareVaultId);
  const manage = () =>
    action.perform(async () => {
      if (personal && !current) await switchWorkspace(personal);
      const state = useVault.getState();
      if (state.phase === "open" && personal && selectShareVaultId(state) === personal) {
        open("shares");
      }
    });
  return { action, autoLockMinutes, personal, current, manage };
}
function SecuritySettings({ open }: { open: (panel: Panel) => void }) {
  const { action, autoLockMinutes, personal, current, manage } = useSecuritySettingsModel(open);
  return (
    <>
      <Banner title="自動ロック" icon={<Icon name="shield" size={24} />}>
        <Field label="自動ロックまでの時間">
          <select value={autoLockMinutes} onChange={changeAutoLock}>
            {AUTO_LOCK_MINUTES.map((minutes) => (
              <option key={minutes} value={minutes}>
                {minutes}分
              </option>
            ))}
          </select>
        </Field>
      </Banner>
      {personal && (
        <Button
          label={current ? "発行済みの閲覧リンク" : "個人保管庫に切り替えて閲覧リンクを管理"}
          disabled={action.busy}
          onClick={manage}
        />
      )}
      <SectionHeading>アクセスの復旧</SectionHeading>
      <p>復旧キーは安全な場所に保管してください。</p>
      <RecoverySettings />
      {import.meta.env.DEV && <CompromiseSettings {...action} />}
      <Disclosure summary="暗号鍵の更新">
        <RotationSettings {...action} />
      </Disclosure>
      {action.message && <Notice variant="success">{action.message}</Notice>}
    </>
  );
}

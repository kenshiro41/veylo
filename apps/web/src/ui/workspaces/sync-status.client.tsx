import { Popover, PopoverDisclosure, PopoverDismiss, PopoverProvider } from "@ariakit/react";
import { shallow } from "@tanstack/react-store";
import {
  useVault,
  syncNow,
  retryLocalSaves,
  isWorkspaceReadOnly,
} from "@/application/vault.client";
import { run } from "@/ui/hooks/use-async-action";
import { useOnlineStatus } from "@/ui/hooks/use-online-status";
import { type Panel } from "@/ui/panel";
import { Icon } from "@/ui/primitives/icon";
import styles from "@/ui/workspaces/sync-status.module.css";

function syncIndicator(
  {
    unsaved,
    saveFailed,
    pending,
    syncStatus,
  }: Pick<
    ReturnType<typeof useVault.getState>,
    "unsaved" | "saveFailed" | "pending" | "syncStatus"
  >,
  online: boolean,
) {
  if (unsaved)
    return saveFailed
      ? { label: "この端末への保存に失敗", icon: "alert" }
      : { label: "この端末に保存しています…", icon: "sync" };
  if (!online) return { label: "オフライン", icon: "alert" };
  if (syncStatus === "同期しています…") return { label: syncStatus, icon: "sync" };
  if (pending) return { label: `${pending}件の未同期`, icon: "sync" };
  const icon = syncIcons[syncStatus] ?? "alert";
  return { label: syncStatus, icon };
}

const syncIcons: Record<string, string> = {
  同期済み: "check",
  この端末に保存: "note",
};

function useSyncStatusModel(panel: (panel: Panel) => void) {
  const state = useVault(
    (candidateState) => ({
      canSync: candidateState.session?.approved && !candidateState.pendingKeys,
      pending: candidateState.pending,
      unsaved: candidateState.unsaved,
      saveFailed: candidateState.saveFailed,
      conflicts: isWorkspaceReadOnly(candidateState) ? 0 : candidateState.conflicts,
      syncStatus: candidateState.syncStatus,
    }),
    { compare: shallow },
  );
  const online = useOnlineStatus();
  const syncOrRetry = () => run(state.unsaved ? retryLocalSaves : syncNow);
  const openConflicts = () => panel("conflicts");
  const indicator = syncIndicator(state, online);
  const syncing = indicator.label === "同期しています…";
  return {
    ...indicator,
    spinning: indicator.icon === "sync" && (Boolean(state.unsaved) || syncing),
    canRetry: state.unsaved || (state.canSync && online),
    unsaved: state.unsaved,
    conflicts: state.conflicts,
    syncOrRetry,
    openConflicts,
  };
}
function SyncStatusTrigger({
  status,
  compact,
}: {
  status: ReturnType<typeof useSyncStatusModel>;
  compact: boolean;
}) {
  const icon = compact && status.conflicts ? "alert" : status.icon;
  const showLabel = !compact && (icon === "alert" || (icon === "sync" && !status.spinning));
  return (
    <PopoverDisclosure
      className={styles.syncStatusTrigger}
      data-testid="sync-status-button"
      aria-label={compact ? `同期ステータス（${status.label}）` : status.label}
      title={status.label}
      data-sync-icon={icon}
      data-spinning={icon === "sync" && status.spinning}
    >
      <Icon name={icon} />
      {showLabel && <span>{status.label}</span>}
    </PopoverDisclosure>
  );
}

export function SyncStatus({
  panel,
  compact,
}: {
  panel: (panel: Panel) => void;
  compact: boolean;
}) {
  const status = useSyncStatusModel(panel);
  const conflicts = status.conflicts > 0 && (
    <button type="button" className={styles.conflictChip} onClick={status.openConflicts}>
      {status.conflicts}件の競合
    </button>
  );
  return (
    <div className={styles.syncStatusGroup}>
      <PopoverProvider placement="bottom-end">
        <SyncStatusTrigger status={status} compact={compact} />
        <Popover
          aria-label="同期ステータス"
          portal={false}
          fixed
          gutter={4}
          unmountOnHide
          className={styles.popup}
        >
          <div className={styles.syncStatusDetails}>
            <output>{status.label}</output>
            {compact && conflicts}
            {status.canRetry && (
              <PopoverDismiss className={styles.syncStatusAction} onClick={status.syncOrRetry}>
                {status.unsaved ? "保存を再試行" : "今すぐ同期"}
              </PopoverDismiss>
            )}
            <PopoverDismiss className={styles.syncStatusAction} aria-label="同期ステータスを閉じる">
              閉じる
            </PopoverDismiss>
          </div>
        </Popover>
      </PopoverProvider>
      {!compact && conflicts}
    </div>
  );
}

import { Popover, PopoverDisclosure, PopoverDismiss, PopoverProvider } from "@ariakit/react";
import { shallow } from "@tanstack/react-store";
import { type MouseEvent, type RefObject, useRef, useState } from "react";
import {
  useVault,
  syncNow,
  retryLocalSaves,
  isCloudAccount,
  isWorkspaceReadOnly,
} from "@/application/vault.client";
import { useAsyncAction } from "@/ui/hooks/use-async-action";
import { useOnlineStatus } from "@/ui/hooks/use-online-status";
import { type OpenPanel } from "@/ui/panel";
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
  if (unsaved) {
    return saveFailed
      ? { label: "この端末への保存に失敗", icon: "alert" }
      : { label: "この端末に保存しています…", icon: "sync" };
  }
  if (!online) return { label: "オフライン", icon: "alert", offlinePending: pending };
  if (syncStatus === "同期しています…") return { label: syncStatus, icon: "sync" };
  if (pending) return { label: `${pending}件の未同期`, icon: "sync" };
  const icon = syncIcons[syncStatus] ?? "alert";
  return { label: syncStatus, icon };
}

const syncIcons: Record<string, string> = {
  同期済み: "check",
  この端末に保存: "note",
};

type LocalStatus = { online: boolean; saveFailed: boolean; saving: boolean };

function localTransition(previous: LocalStatus, current: LocalStatus) {
  if (previous.online !== current.online) {
    return current.online ? "オンラインに復帰しました" : "オフラインになりました";
  }
  if (previous.saveFailed && !current.saveFailed && !current.saving) {
    return "この端末への保存が復旧しました";
  }
  return "";
}

function useLocalAnnouncement(current: LocalStatus) {
  const [previous, setPrevious] = useState(current);
  const [message, setMessage] = useState("");
  if (
    previous.online !== current.online ||
    previous.saveFailed !== current.saveFailed ||
    previous.saving !== current.saving
  ) {
    setPrevious(current);
    setMessage(localTransition(previous, current));
  }
  return message;
}

function syncWarning(status: string) {
  return status === "同期を再試行します" || status.startsWith("未認証の更新") ? status : "";
}

type RecoveryPhase = "idle" | "waiting" | "complete";

function recoveryPhase(previous: RecoveryPhase, status: string, canSync: boolean): RecoveryPhase {
  if (!canSync) return "idle";
  if (syncWarning(status)) return "waiting";
  if (status === "同期しています…") return previous === "waiting" ? previous : "idle";
  if (status === "同期済み" && previous !== "idle") return "complete";
  return "idle";
}

function useRecoveryAnnouncement(status: string, canSync: boolean) {
  const [phase, setPhase] = useState<RecoveryPhase>("idle");
  const next = recoveryPhase(phase, status, canSync);
  if (next !== phase) setPhase(next);
  return next === "complete" ? "同期済み" : "";
}

function sameSyncScope(before: ReturnType<typeof useVault.getState>) {
  const current = useVault.getState();
  return (
    current.phase === "open" &&
    current.accountId === before.accountId &&
    current.workspaceId === before.workspaceId &&
    current.session?.userId === before.session?.userId &&
    current.session?.deviceId === before.session?.deviceId
  );
}

async function manualSyncCompleted() {
  const before = useVault.getState();
  const task = syncNow();
  const started = useVault.getState().syncStatus === "同期しています…";
  await task;
  const current = useVault.getState();
  return (
    started &&
    sameSyncScope(before) &&
    current.syncStatus === "同期済み" &&
    !current.pending &&
    !current.unsaved
  );
}

function useSyncAction(unsaved: number, status: string) {
  const { busy, perform } = useAsyncAction();
  const [message, setMessage] = useState("");
  if (message && status !== "同期済み") setMessage("");
  const syncOrRetry = () => {
    if (busy) return;
    setMessage("");
    if (unsaved) return perform(retryLocalSaves);
    return perform(manualSyncCompleted, "", (completed) => {
      if (completed) setMessage("同期済み");
    });
  };
  return { busy, message, syncOrRetry };
}

function useSyncStatusModel(
  panel: OpenPanel,
  triggerRef: RefObject<HTMLButtonElement | null>,
  compact: boolean,
) {
  const state = useVault(
    (candidateState) => ({
      canSync: candidateState.session?.approved && !candidateState.pendingKeys,
      pending: isCloudAccount(candidateState) ? candidateState.pending : 0,
      error: candidateState.error,
      unsaved: candidateState.unsaved,
      saveFailed: candidateState.saveFailed,
      conflicts: isWorkspaceReadOnly(candidateState) ? 0 : candidateState.conflicts,
      syncStatus: candidateState.syncStatus,
    }),
    { compare: shallow },
  );
  const online = useOnlineStatus();
  const indicator = syncIndicator(state, online);
  const localMessage = useLocalAnnouncement({
    online,
    saveFailed: state.saveFailed,
    saving: Boolean(state.unsaved),
  });
  const recoveringStatus =
    state.syncStatus === "同期済み" && (state.pending || state.unsaved)
      ? "同期しています…"
      : state.syncStatus;
  const recovery = useRecoveryAnnouncement(recoveringStatus, Boolean(state.canSync));
  const action = useSyncAction(state.unsaved, recoveringStatus);
  const openConflicts = (event: MouseEvent<HTMLButtonElement>) =>
    panel("conflicts", { origin: (compact ? triggerRef.current : null) ?? event.currentTarget });
  const syncing = indicator.label === "同期しています…";
  return {
    ...indicator,
    localMessage,
    warning: state.error ? "" : syncWarning(state.syncStatus),
    completion: recovery || action.message,
    spinning: indicator.icon === "sync" && (Boolean(state.unsaved) || syncing),
    canRetry: state.unsaved || (state.canSync && online),
    unsaved: state.unsaved,
    conflicts: state.conflicts,
    syncOrRetry: action.syncOrRetry,
    busy: action.busy,
    openConflicts,
  };
}
function SyncStatusTrigger({
  status,
  compact,
  triggerRef,
}: {
  status: ReturnType<typeof useSyncStatusModel>;
  compact: boolean;
  triggerRef: RefObject<HTMLButtonElement | null>;
}) {
  const icon = compact && status.conflicts ? "alert" : status.icon;
  const showLabel = !compact && (icon === "alert" || (icon === "sync" && !status.spinning));
  return (
    <PopoverDisclosure
      ref={triggerRef}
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

export function SyncStatus({ panel, compact }: { panel: OpenPanel; compact: boolean }) {
  const triggerRef = useRef<HTMLButtonElement>(null);
  const status = useSyncStatusModel(panel, triggerRef, compact);
  const conflictsLabel = `${status.conflicts}件の競合`;
  return (
    <div className={styles.syncStatusGroup}>
      <output className={styles.announcement} data-testid="sync-announcement">
        {status.localMessage}
      </output>
      <output className={styles.announcement} data-testid="sync-warning">
        {status.warning}
      </output>
      <output className={styles.announcement} data-testid="sync-completion">
        {status.completion}
      </output>
      <PopoverProvider placement="bottom-end">
        <SyncStatusTrigger status={status} compact={compact} triggerRef={triggerRef} />
        <Popover
          aria-label="同期ステータス"
          portal={false}
          fixed
          gutter={4}
          unmountOnHide
          className={styles.popup}
        >
          <div className={styles.syncStatusDetails}>
            <span>{status.label}</span>
            {Boolean(status.offlinePending) && <span>{status.offlinePending}件の未同期</span>}
            {compact && status.conflicts > 0 && (
              <PopoverDismiss className={styles.conflictChip} onClick={status.openConflicts}>
                {conflictsLabel}
              </PopoverDismiss>
            )}
            {status.canRetry && (
              <PopoverDismiss
                className={styles.syncStatusAction}
                onClick={status.syncOrRetry}
                disabled={status.busy}
              >
                {status.unsaved ? "保存を再試行" : "今すぐ同期"}
              </PopoverDismiss>
            )}
            <PopoverDismiss className={styles.syncStatusAction} aria-label="同期ステータスを閉じる">
              閉じる
            </PopoverDismiss>
          </div>
        </Popover>
      </PopoverProvider>
      {!compact && status.conflicts > 0 && (
        <button type="button" className={styles.conflictChip} onClick={status.openConflicts}>
          {conflictsLabel}
        </button>
      )}
    </div>
  );
}

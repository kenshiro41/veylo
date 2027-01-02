import {
  type AppUpdateState,
  applyAppUpdate,
  checkForAppUpdate,
  dismissAppUpdate,
  useAppUpdate,
} from "@/application/lifecycle/sw-update.client";
import { useVault } from "@/application/vault.client";
import { run } from "@/ui/hooks/use-async-action";
import { Button } from "@/ui/primitives/button.client";
import { Icon } from "@/ui/primitives/icon";
import { IconButton } from "@/ui/primitives/icon-button.client";
import styles from "@/ui/app-update-banner.module.css";

interface UpdateCopy {
  icon: "sync" | "alert";
  title: string;
  detail?: string;
  actionLabel?: string;
  busy?: boolean;
}

function resolveAvailableCopy(
  state: Extract<AppUpdateState, { status: "available" }>,
  pending: number,
): UpdateCopy {
  const actionLabel = state.controllerSwitched ? "再読み込み" : "更新する";
  if (state.deferredReason === "save-failed") {
    return {
      icon: "alert",
      title: "保存に失敗したため更新を延期しました",
      detail: "保存を再試行してから更新してください。",
      actionLabel,
    };
  }
  if (state.deferredReason === "unsaved") {
    return {
      icon: "alert",
      title: "未保存の変更があるため更新を延期しました",
      detail: "保存の完了後に更新してください。",
      actionLabel,
    };
  }
  if (state.controllerSwitched) {
    return {
      icon: "sync",
      title: "アプリの更新があります",
      detail: "新しいバージョンを反映するには再読み込みしてください。",
      actionLabel,
    };
  }
  return {
    icon: "sync",
    title: "アプリの更新があります",
    ...(pending > 0 ? { detail: "未送信の変更は端末に保持されます。" } : {}),
    actionLabel,
  };
}

function resolveUpdateCopy(state: AppUpdateState, pending: number): UpdateCopy | null {
  switch (state.status) {
    case "idle":
      return null;
    case "applying":
      return { icon: "sync", title: "更新を準備しています…", actionLabel: "更新中", busy: true };
    case "failed":
      return {
        icon: "alert",
        title: "アプリを更新できませんでした",
        detail: "現在のバージョンで引き続き利用できます。",
        actionLabel: "再試行",
      };
    case "available":
      return resolveAvailableCopy(state, pending);
  }
}

const handleApply = () => run(applyAppUpdate);
const handleRetry = () => run(checkForAppUpdate);

export function AppUpdateBanner() {
  const state = useAppUpdate((current) => current);
  const pending = useVault((current) => current.pending);
  if (state.status === "idle") return null;
  if ((state.status === "available" || state.status === "failed") && state.dismissed) return null;
  const copy = resolveUpdateCopy(state, pending);
  if (!copy) return null;
  const onAction = state.status === "failed" ? handleRetry : handleApply;
  return (
    <output className={styles.banner} data-testid="app-update-banner">
      <span className={styles.icon} aria-hidden="true">
        <Icon name={copy.icon} />
      </span>
      <div className={styles.body}>
        <strong>{copy.title}</strong>
        {copy.detail && <small>{copy.detail}</small>}
      </div>
      <div className={styles.actions}>
        {copy.actionLabel && (
          <Button
            label={copy.actionLabel}
            variant="primary"
            size="sm"
            busy={copy.busy}
            disabled={copy.busy}
            onClick={onAction}
          />
        )}
        {state.status !== "applying" && (
          <IconButton name="close" label="更新通知を閉じる" onClick={dismissAppUpdate} />
        )}
      </div>
    </output>
  );
}

export function SettingsUpdateAction() {
  const state = useAppUpdate((current) => current);
  const pending = useVault((current) => current.pending);
  const copy = resolveUpdateCopy(state, pending);
  if (!copy) return null;
  const onAction = state.status === "failed" ? handleRetry : handleApply;
  return (
    <div className={styles.settingsRow} data-testid="settings-update-action">
      <div>
        <strong>{copy.title}</strong>
        {copy.detail && <small>{copy.detail}</small>}
      </div>
      {copy.actionLabel && (
        <Button
          label={copy.actionLabel}
          variant="primary"
          size="sm"
          busy={copy.busy}
          disabled={copy.busy}
          onClick={onAction}
        />
      )}
    </div>
  );
}

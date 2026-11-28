import { useEffect, useRef } from "react";
import { useVault } from "@/application/vault.client";
import { Icon } from "@/ui/primitives/icon";
import { IconButton } from "@/ui/primitives/icon-button.client";
import styles from "@/ui/error-notice.module.css";

const dismissError = () => useVault.setState({ error: "" });

function useErrorNoticeModel() {
  const error = useVault((s) => s.error);
  const notice = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!error) return;
    const frame = requestAnimationFrame(() => notice.current?.showPopover());
    return () => cancelAnimationFrame(frame);
  }, [error]);
  return { error, notice };
}
export function ErrorNotice() {
  const { error, notice } = useErrorNoticeModel();
  return (
    <div>
      {error && (
        <div ref={notice} popover="manual" role="alert" className={styles.toast}>
          <Icon name="shield" />
          <span>{error}</span>
          <IconButton
            name="close"
            label="エラーを閉じる"
            className={styles.closeButton}
            onClick={dismissError}
          />
        </div>
      )}
    </div>
  );
}

import { Dialog, DialogHeading, Tooltip, TooltipAnchor, useTooltipStore } from "@ariakit/react";
import { type ComponentProps, type ReactNode, useEffect, useRef } from "react";
import { useVault } from "@/application/vault.client";
import { Icon } from "@/ui/icon";
import styles from "@/ui/primitives.module.css";

const dismissError = () => useVault.setState({ error: "" });

function ModalHeading({ children, ...props }: ComponentProps<"h2">) {
  return <h2 {...props}>{children}</h2>;
}

export function Brand() {
  return (
    <div className="brand">
      <img className="brand-mark" src="/icon.svg" alt="" width={36} height={36} />
      <span>
        veylo<span className="brand-dot">.</span>
      </span>
    </div>
  );
}
export function IconButton({
  name,
  label,
  onClick,
  active = false,
}: {
  name: string;
  label: string;
  onClick: () => void;
  active?: boolean;
}) {
  return (
    <button
      type="button"
      className={`icon-button ${active ? "active" : ""}`}
      aria-label={label}
      title={label}
      onClick={onClick}
    >
      <Icon name={name} />
    </button>
  );
}
export function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="field">
      <span>{label}</span>
      {children}
    </label>
  );
}
export function SecurityIcon({ name, label }: { name: string; label: string }) {
  const tooltip = useTooltipStore();
  return (
    <>
      <TooltipAnchor
        store={tooltip}
        render={<button type="button" aria-label={label} />}
        className="icon-button"
        aria-label={label}
        onClick={tooltip.show}
      >
        <Icon name={name} size={16} />
      </TooltipAnchor>
      <Tooltip store={tooltip} portal={false} fixed className={styles.tooltip}>
        {label}
      </Tooltip>
    </>
  );
}
export function Modal({
  title,
  children,
  close,
}: {
  title: string;
  children: ReactNode;
  close: () => void;
}) {
  return (
    <Dialog
      open
      modal
      portal={false}
      onClose={close}
      backdrop={<div className={styles.backdrop} />}
      className={`modal ${styles.dialog}`}
    >
      <div className="modal-head">
        <DialogHeading render={<ModalHeading />}>{title}</DialogHeading>
        <IconButton name="close" label="閉じる" onClick={close} />
      </div>
      {children}
      <ErrorNotice />
    </Dialog>
  );
}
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
        <div ref={notice} popover="manual" role="alert" className="error-toast">
          <Icon name="shield" />
          <span>{error}</span>
          <IconButton name="close" label="エラーを閉じる" onClick={dismissError} />
        </div>
      )}
    </div>
  );
}

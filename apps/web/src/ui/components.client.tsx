const dismissError = () => useVault.setState({ error: "" });
import { Dialog } from "@astryxdesign/core/Dialog";
import { Tooltip } from "@astryxdesign/core/Tooltip";
import { type ComponentProps, type ReactNode, useEffect, useRef } from "react";
import { useVault } from "@/application/vault.client";
import { Icon } from "@/ui/icon";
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
  initialFocus = false,
}: {
  name: string;
  label: string;
  onClick: () => void;
  active?: boolean;
  initialFocus?: boolean;
}) {
  return (
    <button
      type="button"
      className={`icon-button ${active ? "active" : ""}`}
      aria-label={label}
      data-autofocus={initialFocus || undefined}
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
  return (
    <Tooltip content={label} touchTrigger="tap">
      <button type="button" className="icon-button" aria-label={label}>
        <Icon name={name} size={16} />
      </button>
    </Tooltip>
  );
}
function useModalModel({
  title,
  children,
  close,
}: {
  title: string;
  children: ReactNode;
  close: () => void;
}) {
  const handleOpenChange: NonNullable<ComponentProps<typeof Dialog>["onOpenChange"]> = (open) => {
    if (!open) close();
  };
  return { title, handleOpenChange: handleOpenChange, close, children };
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
  const { handleOpenChange } = useModalModel({ title, children, close });
  return (
    <Dialog
      isOpen
      aria-label={title}
      onOpenChange={handleOpenChange}
      width="min(92vw, 560px)"
      className="modal"
    >
      <div className="modal-head">
        <h2>{title}</h2>
        <IconButton name="close" label="閉じる" onClick={close} initialFocus />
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
    if (!error) return; // DialogのshowModal後に、トーストをその上のレイヤーへ表示する。
    const frame = requestAnimationFrame(() => notice.current?.showPopover());
    return () => cancelAnimationFrame(frame);
  }, [error]);
  return { error, notice };
}
export function ErrorNotice() {
  const { error, notice } = useErrorNoticeModel();
  return error ? (
    <div ref={notice} popover="manual" role="alert" className="error-toast">
      <Icon name="shield" />
      <span>{error}</span>
      <IconButton name="close" label="エラーを閉じる" onClick={dismissError} />
    </div>
  ) : null;
}

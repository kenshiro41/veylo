import { Dialog as AriakitDialog, DialogHeading } from "@ariakit/react";
import { type ComponentProps, type KeyboardEvent, type ReactNode } from "react";
import { IconButton } from "@/ui/primitives/icon-button.client";
import styles from "@/ui/primitives/dialog.module.css";

const tabbableSelector =
  'a[href], button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), summary, [tabindex]:not([tabindex="-1"])';

function Heading({ children, ...props }: ComponentProps<"h2">) {
  return <h2 {...props}>{children}</h2>;
}

function trapDialogTab(event: KeyboardEvent<HTMLDivElement>) {
  if (event.key !== "Tab") return;
  const dialog = event.currentTarget;
  const tabbables = Array.from(dialog.querySelectorAll<HTMLElement>(tabbableSelector)).filter(
    (element) => element.tabIndex >= 0 && !element.hidden && element.getClientRects().length > 0,
  );
  if (tabbables.length === 0) return;
  const first = tabbables[0];
  const last = tabbables[tabbables.length - 1];
  const active = document.activeElement;
  if (event.shiftKey) {
    if (active === first || active === dialog || !dialog.contains(active)) {
      event.preventDefault();
      last.focus();
    }
  } else if (active === last || !dialog.contains(active)) {
    event.preventDefault();
    first.focus();
  }
}

export function Dialog({
  title,
  children,
  close,
}: {
  title: string;
  children: ReactNode;
  close: () => void;
}) {
  return (
    <AriakitDialog
      open
      modal
      portal={false}
      onClose={close}
      onKeyDown={trapDialogTab}
      backdrop={<div className={styles.backdrop} />}
      className={`modal ${styles.dialog}`}
    >
      <div className={`modal-head ${styles.heading}`}>
        <DialogHeading render={<Heading />}>{title}</DialogHeading>
        <IconButton name="close" label="閉じる" onClick={close} />
      </div>
      {children}
    </AriakitDialog>
  );
}

import { Dialog as AriakitDialog, DialogHeading } from "@ariakit/react";
import { type ComponentProps, type ReactNode } from "react";
import { IconButton } from "@/ui/primitives/icon-button.client";
import styles from "@/ui/primitives/dialog.module.css";

function ModalHeading({ children, ...props }: ComponentProps<"h2">) {
  return <h2 {...props}>{children}</h2>;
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
      backdrop={<div className={styles.backdrop} />}
      className={`modal ${styles.dialog}`}
    >
      <div className={`modal-head ${styles.heading}`}>
        <DialogHeading render={<ModalHeading />}>{title}</DialogHeading>
        <IconButton name="close" label="閉じる" onClick={close} />
      </div>
      {children}
    </AriakitDialog>
  );
}

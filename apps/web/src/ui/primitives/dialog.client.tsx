import {
  Dialog as AriakitDialog,
  DialogDismiss,
  DialogHeading,
  FocusTrapRegion,
} from "@ariakit/react";
import { type ComponentProps, type ReactNode } from "react";
import { IconButton } from "@/ui/primitives/icon-button.client";
import styles from "@/ui/primitives/dialog.module.css";

function Heading({ children, ...props }: ComponentProps<"h2">) {
  return <h2 {...props}>{children}</h2>;
}

export function Dialog({
  title,
  children,
  close,
  dismissible = true,
  size = "md",
  finalFocus,
}: {
  title: string;
  children?: ReactNode;
  close: () => void;
  dismissible?: boolean;
  size?: "md" | "lg";
  finalFocus?: ComponentProps<typeof AriakitDialog>["finalFocus"];
}) {
  return (
    <AriakitDialog
      open
      modal
      aria-modal="true"
      portal={false}
      finalFocus={finalFocus}
      onClose={dismissible ? close : undefined}
      hideOnEscape={dismissible ? undefined : false}
      hideOnInteractOutside={dismissible ? undefined : false}
      backdrop={<div className={styles.backdrop} />}
      className={size === "lg" ? `${styles.dialog} ${styles.large}` : styles.dialog}
    >
      <FocusTrapRegion enabled>
        <div className={styles.heading}>
          <DialogHeading render={<Heading />}>{title}</DialogHeading>
          <DialogDismiss
            disabled={!dismissible}
            render={<IconButton name="close" label="閉じる" />}
          />
        </div>
        {children}
      </FocusTrapRegion>
    </AriakitDialog>
  );
}

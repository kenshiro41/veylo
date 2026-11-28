import { type ReactNode } from "react";
import { ErrorNotice } from "@/ui/error-notice.client";
import { Dialog } from "@/ui/primitives/dialog.client";

export function Modal({
  title,
  children,
  close,
  dismissible = true,
}: {
  title: string;
  children: ReactNode;
  close: () => void;
  dismissible?: boolean;
}) {
  return (
    <Dialog title={title} close={close} dismissible={dismissible}>
      {children}
      <ErrorNotice />
    </Dialog>
  );
}

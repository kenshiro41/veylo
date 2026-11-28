import { type ReactNode } from "react";
import { ErrorNotice } from "@/ui/error-notice.client";
import { Dialog } from "@/ui/primitives/dialog.client";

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
    <Dialog title={title} close={close}>
      {children}
      <ErrorNotice />
    </Dialog>
  );
}

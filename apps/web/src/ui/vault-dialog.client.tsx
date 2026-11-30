import { type ComponentProps, type ReactNode } from "react";
import { ErrorNotice } from "@/ui/error-notice.client";
import { Dialog } from "@/ui/primitives/dialog.client";

export function Modal({
  title,
  children,
  close,
  dismissible = true,
  finalFocus,
}: {
  title: string;
  children: ReactNode;
  close: () => void;
  dismissible?: boolean;
  finalFocus?: ComponentProps<typeof Dialog>["finalFocus"];
}) {
  return (
    <Dialog title={title} close={close} dismissible={dismissible} finalFocus={finalFocus}>
      {children}
      <ErrorNotice />
    </Dialog>
  );
}

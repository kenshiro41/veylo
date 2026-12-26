import { type AppLink } from "@/application/app-link.client";
import { DeviceApprovalDialog } from "@/ui/devices/device-approval.client";
import { OobApprovalLinkDialog } from "@/ui/devices/oob-approval-review.client";
import { WorkspaceInvitationDialog } from "@/ui/workspaces/workspace-invitation.client";

export function AppLinkDialog({
  link,
  close,
  devices,
}: {
  link: AppLink;
  close: () => void;
  devices: () => void;
}) {
  if (link.kind === "workspace-invitation") {
    return <WorkspaceInvitationDialog invitation={link.code} close={close} devices={devices} />;
  }
  if (link.kind === "oob-approval") {
    return <OobApprovalLinkDialog key={link.requestId} requestId={link.requestId} close={close} />;
  }
  return (
    <DeviceApprovalDialog
      key={link.request ?? link.deviceId}
      id={link.deviceId}
      request={link.request}
      close={close}
      devices={devices}
    />
  );
}

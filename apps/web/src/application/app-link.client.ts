import { fingerprintSchema, idSchema } from "@veylo/shared";
import {
  invitationHashPrefix,
  parseWorkspaceInvitation,
} from "@/application/workspaces/workspace-invitation.client";

export const deviceApprovalHashPrefix = "#approve-device=";

export type AppLink =
  | { kind: "workspace-invitation"; code: string }
  | { kind: "device-approval"; deviceId: string; fingerprint?: string };

function readDeviceApprovalLink(raw: string): AppLink | undefined {
  const parts = raw.split(".");
  if (parts.length > 2) return;
  const id = idSchema.safeParse(parts[0]);
  if (!id.success) return;
  if (parts.length === 1) return { kind: "device-approval", deviceId: id.data };
  const fp = fingerprintSchema.safeParse(parts[1]);
  if (!fp.success) return;
  return { kind: "device-approval", deviceId: id.data, fingerprint: fp.data };
}

export function readAppLink(url: URL): AppLink | undefined {
  if (url.hash.startsWith(invitationHashPrefix)) {
    const invitation = parseWorkspaceInvitation(url.href);
    if (invitation) return { kind: "workspace-invitation", code: invitation.code };
    return;
  }
  if (!url.search && url.hash.startsWith(deviceApprovalHashPrefix))
    return readDeviceApprovalLink(url.hash.slice(deviceApprovalHashPrefix.length));
}

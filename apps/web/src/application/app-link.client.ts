import * as v from "valibot";
import { parseApprovalRequest } from "@/application/devices/device-trust.client";
import {
  invitationHashPrefix,
  parseWorkspaceInvitation,
} from "@/application/workspaces/workspace-invitation.client";
import { fingerprintSchema, idSchema, type OobApprovalPayload } from "@veylo/shared";

export const deviceApprovalHashPrefix = "#approve-device=";

export type AppLink =
  | { kind: "workspace-invitation"; code: string }
  | { kind: "device-approval"; deviceId: string; request?: string }
  | { kind: "oob-approval"; payload: OobApprovalPayload };

function readDeviceApprovalLink(raw: string): AppLink | undefined {
  const request = parseApprovalRequest(raw);
  if (request) return { kind: "device-approval", deviceId: request.deviceId, request: raw };
  const parts = raw.split(".");
  const [id, fingerprint] = parts;
  if (
    v.safeParse(idSchema, id).success &&
    (parts.length === 1 ||
      (parts.length === 2 && v.safeParse(fingerprintSchema, fingerprint).success))
  )
    return { kind: "device-approval", deviceId: id };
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

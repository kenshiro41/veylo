import { useLayoutEffect, useState } from "react";
import { fingerprintSchema, idSchema } from "@veylo/shared";
import { report } from "../application/vault.client";
import {
  invitationHashPrefix,
  parseWorkspaceInvitation,
} from "../application/workspace-invitation.client";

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

function readAppLink(url: URL): AppLink | undefined {
  if (url.hash.startsWith(invitationHashPrefix)) {
    const invitation = parseWorkspaceInvitation(url.href);
    if (invitation) return { kind: "workspace-invitation", code: invitation.code };
    return;
  }
  if (!url.search) return readDeviceApprovalLink(url.hash.slice(deviceApprovalHashPrefix.length));
}

export function useAppLink() {
  const [link, setLink] = useState<AppLink | null>(null);
  useLayoutEffect(() => {
    const receive = () => {
      if (location.pathname !== "/") return;
      const invitation = location.hash.startsWith(invitationHashPrefix);
      if (!invitation && !location.hash.startsWith(deviceApprovalHashPrefix)) return;
      const incoming = readAppLink(new URL(location.href));
      window.history.replaceState(
        window.history.state,
        "",
        `${location.pathname}${location.search}`,
      );
      if (incoming) setLink(incoming);
      else report(new Error(invitation ? "招待リンクが不正です" : "端末の承認リンクが不正です"));
    };
    receive();
    window.addEventListener("popstate", receive, true);
    window.addEventListener("hashchange", receive);
    return () => {
      window.removeEventListener("popstate", receive, true);
      window.removeEventListener("hashchange", receive);
    };
  }, []);
  const dismiss = () => setLink((current) => (current === link ? null : current));
  const clear = () => setLink(null);
  return { link, dismiss, clear };
}

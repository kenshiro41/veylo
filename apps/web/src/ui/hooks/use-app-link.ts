import { useLayoutEffect, useState } from "react";
import { report } from "../../application/vault.client";
import { invitationHashPrefix } from "../../application/workspaces/workspace-invitation.client";
import {
  type AppLink,
  deviceApprovalHashPrefix,
  readAppLink,
} from "../../application/app-link.client";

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

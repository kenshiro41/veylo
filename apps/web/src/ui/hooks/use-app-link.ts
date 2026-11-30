import { useSelector } from "@tanstack/react-store";
import { useLayoutEffect, useState } from "react";
import { type AppLink, deviceApprovalHashPrefix, readAppLink } from "@/application/app-link.client";
import { incomingApproval } from "@/application/devices/approval-secret.client";
import {
  clearReceivedApprovalLink,
  subscribeReceivedApprovalLink,
} from "@/application/devices/device-approval-link.client";
import { report, useVault } from "@/application/vault.client";
import { invitationHashPrefix } from "@/application/workspaces/workspace-invitation.client";

export function useAppLink() {
  const [storedLink, setLink] = useState<AppLink | null>(null);
  const activeId = useSelector(incomingApproval.store, (value) => value?.payload.requestId);
  const expired = storedLink?.kind === "oob-approval" && storedLink.requestId !== activeId;
  const link = expired ? null : storedLink;
  useLayoutEffect(() => {
    const unsubscribe = subscribeReceivedApprovalLink((requestId) =>
      setLink({ kind: "oob-approval", requestId }),
    );
    let prior = useVault.getState().session;
    const unsubscribeAccount = useVault.subscribe((state) => {
      const current = state.session;
      if (prior && (prior.userId !== current?.userId || prior.deviceId !== current.deviceId)) {
        incomingApproval.clear();
        setLink((currentLink) => (currentLink?.kind === "oob-approval" ? null : currentLink));
      }
      prior = current;
    });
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
      unsubscribe();
      unsubscribeAccount();
      window.removeEventListener("popstate", receive, true);
      window.removeEventListener("hashchange", receive);
    };
  }, []);
  const dismiss = () => {
    if (link?.kind === "oob-approval") incomingApproval.clear(link.requestId);
    setLink((current) => (current === link ? null : current));
  };
  const clear = () => {
    clearReceivedApprovalLink();
    incomingApproval.clear();
    setLink(null);
  };
  return { link, dismiss, clear };
}

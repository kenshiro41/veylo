import { useLayoutEffect, useState } from "react";
import { Button } from "@astryxdesign/core/Button";
import { joinWorkspace, report, useVault } from "../application/vault.client";
import {
  invitationHashPrefix,
  parseWorkspaceInvitation,
} from "../application/workspace-invitation.client";
import { Modal } from "./components.client";
import { useAsyncAction } from "./use-async-action";

export function useWorkspaceInvitation() {
  const [invitation, setInvitation] = useState<string | null>(null);
  useLayoutEffect(() => {
    const receive = () => {
      if (location.pathname !== "/" || !location.hash.startsWith(invitationHashPrefix)) return;
      const incoming = parseWorkspaceInvitation(location.href);
      window.history.replaceState(
        window.history.state,
        "",
        `${location.pathname}${location.search}`,
      );
      if (incoming) setInvitation(incoming.code);
      else report(new Error("招待リンクが不正です"));
    };
    receive();
    // Capture same-document links before the router updates the page URL.
    window.addEventListener("popstate", receive, true);
    window.addEventListener("hashchange", receive);
    return () => {
      window.removeEventListener("popstate", receive, true);
      window.removeEventListener("hashchange", receive);
    };
  }, []);
  const dismiss = () => setInvitation((current) => (current === invitation ? null : current));
  return { invitation, dismiss };
}

function useInvitationConfirmation(invitation: string, close: () => void) {
  const connected = useVault((state) => state.cloud && state.approved);
  const { busy, perform } = useAsyncAction();
  const accept = () => perform(() => joinWorkspace(invitation), "", close);
  return { connected, busy, accept };
}

export function WorkspaceInvitationDialog({
  invitation,
  close,
  devices,
}: {
  invitation: string;
  close: () => void;
  devices: () => void;
}) {
  const { connected, busy, accept } = useInvitationConfirmation(invitation, close);
  return (
    <Modal title="ワークスペースへの招待" close={close}>
      {connected ? (
        <>
          <p>
            参加すると共有メモを閲覧・編集できます。信頼できる相手からの招待だけを承認してください。
          </p>
          <Button
            label="ワークスペースに参加"
            variant="primary"
            isLoading={busy}
            onClick={accept}
          />
        </>
      ) : (
        <>
          <p>参加するには、パスキーでのログインまたは登録と端末の承認が必要です。</p>
          <Button label="端末管理を開く" variant="primary" onClick={devices} />
        </>
      )}
    </Modal>
  );
}

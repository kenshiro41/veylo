import { Button } from "@astryxdesign/core/Button";
import { joinWorkspace, useVault } from "../../application/vault.client";
import { Modal } from "../components.client";
import { useAsyncAction } from "../hooks/use-async-action";

function useInvitationConfirmation(invitation: string, close: () => void) {
  const connected = useVault((state) => state.session?.approved);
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
            別のユーザーが共有したワークスペースに参加します。編集範囲は所有者の設定に従います。ご自身の別端末で開く場合は「既存アカウントでログイン」からログインしてください。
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
          <p>
            他者の共有ワークスペースへ参加するにはパスキーでログインし、承認済み端末で承認してください。ご自身のアカウントを新しい端末で開く場合もまずログインします。
          </p>
          <Button label="端末管理を開く" variant="primary" onClick={devices} />
        </>
      )}
    </Modal>
  );
}

import { joinWorkspace, useVault } from "@/application/vault.client";
import { useAsyncAction } from "@/ui/hooks/use-async-action";
import { Button } from "@/ui/primitives/button.client";
import { Modal } from "@/ui/vault-dialog.client";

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
            別のユーザーが共有したワークスペースに参加します。編集権限は所有者の設定に従います。ご自身の別端末で開く場合は、このリンクではなく「パスキーで開く」からログインしてください。
          </p>
          <p>
            設定中のアカウント表示名とアバターは、参加先ワークスペースのメンバーに表示されます。
          </p>
          <Button label="ワークスペースに参加" variant="primary" busy={busy} onClick={accept} />
        </>
      ) : (
        <>
          <p>
            共有ワークスペースへ参加するには、パスキーでログイン（またはクラウド同期に再接続）し、端末の承認が必要な場合は承認済み端末でこの端末を承認してください。ご自身のアカウントを新しい端末で開く場合も、まずログインしてください。
          </p>
          <Button label="端末管理を開く" variant="primary" onClick={devices} />
        </>
      )}
    </Modal>
  );
}

import {
  checkApproval,
  closeLocalAccount,
  connect,
  disconnect,
  isCloudAccount,
  logout,
  useVault,
} from "@/application/vault.client";
import { EnableSync } from "@/ui/devices/account-display-name-form.client";
import { ApprovedDevices } from "@/ui/devices/approved-devices.client";
import { PendingDeviceApproval } from "@/ui/devices/device-approval.client";
import { LocalPasskeySettings } from "@/ui/devices/passkeys-section.client";
import { useAsyncAction } from "@/ui/hooks/use-async-action";
import { Banner } from "@/ui/primitives/banner.client";
import { Button } from "@/ui/primitives/button.client";
import { Icon } from "@/ui/primitives/icon";
import { Notice } from "@/ui/primitives/notice.client";
import styles from "@/ui/primitives/surface.module.css";

function useDeviceSettingsModel(close: () => void) {
  const cloud = useVault((state) => !!state.session);
  const approved = useVault((state) => state.session?.approved && !state.approvalRequest);
  const pending = useVault((state) => state.pending);
  const { busy, message, perform } = useAsyncAction();
  const login = () => perform(() => connect("login"));
  const verifyApproval = () => perform(checkApproval);
  const endSession = () => perform(disconnect);
  const signOut = () => perform(logout, "", close);
  const switchLocalAccount = () => perform(closeLocalAccount, "", close);
  return {
    cloud,
    approved,
    pending,
    busy,
    message,
    perform,
    login,
    verifyApproval,
    endSession,
    signOut,
    switchLocalAccount,
  };
}

function syncBannerHeading(registered: boolean, accountDisplayName?: string) {
  const base = registered ? "端末間同期" : "この端末のみ";
  return accountDisplayName ? `${base} · ${accountDisplayName}` : base;
}

function syncBannerDescription({
  cloud,
  approved,
  registered,
  pending,
}: {
  cloud: boolean;
  approved: boolean | undefined;
  registered: boolean;
  pending: number;
}) {
  if (cloud) {
    if (!approved) return "この端末は承認待ちです。承認されるまで同期は保留されます。";
    return pending > 0
      ? `この端末は承認済みです。未同期の変更（${pending}件）はこの端末に保存されています。`
      : "この端末は承認済みです。";
  }
  if (registered) {
    return pending > 0
      ? `クラウド同期を停止しています（この端末での編集は続けられます）。未同期の変更（${pending}件）は再接続後に同期されます。`
      : "クラウド同期を停止しています（この端末での編集は続けられます）。同期を再開するには再接続してください。";
  }
  return "この端末だけに保存しています。複数端末で同期するには下でパスキーを設定してください。";
}

export default function DeviceSettings({ close }: { close: () => void }) {
  const registered = useVault(isCloudAccount);
  const accountDisplayName = useVault((state) => state.accountDisplayName);
  const {
    cloud,
    approved,
    pending,
    busy,
    message,
    perform,
    login,
    verifyApproval,
    endSession,
    signOut,
    switchLocalAccount,
  } = useDeviceSettingsModel(close);
  return (
    <>
      <Banner
        title={syncBannerHeading(registered, accountDisplayName)}
        icon={<Icon name="cloud" size={24} />}
      >
        <p>{syncBannerDescription({ cloud, approved, registered, pending })}</p>
      </Banner>
      {!cloud ? (
        <>
          {!registered && <EnableSync busy={busy} perform={perform} />}
          {!registered && <LocalPasskeySettings busy={busy} />}
          <div className={styles.actions}>
            {registered ? (
              <>
                <Button label="クラウド同期に再接続" busy={busy} onClick={login} />
                <Button
                  label="ログアウト（別アカウントへ切り替え）"
                  busy={busy}
                  onClick={signOut}
                />
              </>
            ) : (
              <Button label="別のアカウントでログイン" busy={busy} onClick={switchLocalAccount} />
            )}
          </div>
        </>
      ) : !approved ? (
        <>
          <PendingDeviceApproval />
          <div className={styles.actions}>
            <Button label="承認状態を確認" busy={busy} onClick={verifyApproval} />
            <Button label="クラウド同期を停止" busy={busy} onClick={endSession} />
            <Button label="ログアウト（別アカウントへ切り替え）" busy={busy} onClick={signOut} />
          </div>
        </>
      ) : (
        <ApprovedDevices close={close} busy={busy} perform={perform} />
      )}
      {message && <Notice variant="success">{message}</Notice>}
    </>
  );
}

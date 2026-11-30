import {
  checkApproval,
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
  const { busy, message, perform } = useAsyncAction();
  const login = () => perform(() => connect("login"));
  const verifyApproval = () => perform(checkApproval);
  const endSession = () => perform(disconnect);
  const signOut = () => perform(logout, "", close);
  return {
    cloud,
    approved,
    busy,
    message,
    perform,
    login,
    verifyApproval,
    endSession,
    signOut,
  };
}

function syncBannerHeading(accountDisplayName?: string) {
  return accountDisplayName ? `端末間同期 · ${accountDisplayName}` : "端末間同期";
}

export default function DeviceSettings({ close }: { close: () => void }) {
  const registered = useVault(isCloudAccount);
  const accountDisplayName = useVault((state) => state.accountDisplayName);
  const { cloud, approved, busy, message, perform, login, verifyApproval, endSession, signOut } =
    useDeviceSettingsModel(close);
  return (
    <>
      <Banner title={syncBannerHeading(accountDisplayName)} icon={<Icon name="cloud" size={24} />}>
        <p>
          {cloud
            ? approved
              ? "この端末は承認済みです。"
              : "この端末は承認待ちです。"
            : registered
              ? "同期するにはログインしてください。"
              : "この端末に保存しています。"}
        </p>
      </Banner>
      {!cloud ? (
        <>
          {!registered && <EnableSync busy={busy} perform={perform} />}
          {!registered && <LocalPasskeySettings busy={busy} />}
          <div className={styles.actions}>
            <Button label="パスキーでログイン" busy={busy} onClick={login} />
            {registered && <Button label="ログアウト" busy={busy} onClick={signOut} />}
          </div>
        </>
      ) : !approved ? (
        <>
          <PendingDeviceApproval />
          <div className={styles.actions}>
            <Button label="承認状態を確認" busy={busy} onClick={verifyApproval} />
            <Button label="セッションを終了" busy={busy} onClick={endSession} />
            <Button label="ログアウト" busy={busy} onClick={signOut} />
          </div>
        </>
      ) : (
        <ApprovedDevices close={close} busy={busy} perform={perform} />
      )}
      {message && <Notice variant="success">{message}</Notice>}
    </>
  );
}

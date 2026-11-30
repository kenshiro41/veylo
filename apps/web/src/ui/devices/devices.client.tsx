import { type ComponentProps, type SubmitEvent, useState } from "react";
import {
  checkApproval,
  connect,
  disconnect,
  isCloudAccount,
  logout,
  useVault,
} from "@/application/vault.client";
import { ApprovedDevices } from "@/ui/devices/approved-devices.client";
import { PendingDeviceApproval } from "@/ui/devices/device-approval.client";
import { LocalPasskeySettings } from "@/ui/devices/passkeys-section.client";
import { useAsyncAction } from "@/ui/hooks/use-async-action";
import { Banner } from "@/ui/primitives/banner.client";
import { Button } from "@/ui/primitives/button.client";
import { Field } from "@/ui/primitives/field.client";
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

export default function DeviceSettings({ close }: { close: () => void }) {
  const registered = useVault(isCloudAccount);
  const { cloud, approved, busy, message, perform, login, verifyApproval, endSession, signOut } =
    useDeviceSettingsModel(close);
  return (
    <>
      <Banner title="端末間同期" icon={<Icon name="cloud" size={24} />}>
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

function useEnableSync(perform: ReturnType<typeof useAsyncAction>["perform"]) {
  const [key, setKey] = useState("");
  const changeKey: NonNullable<ComponentProps<"input">["onChange"]> = (event) =>
    setKey(event.target.value);
  const clearKey = () => setKey("");
  const submit = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    return perform(() => connect("register", key), "パスキーを登録しました", clearKey);
  };
  return { key, changeKey, submit };
}

function EnableSync({
  busy,
  perform,
}: {
  busy: boolean;
  perform: ReturnType<typeof useAsyncAction>["perform"];
}) {
  const { key, changeKey, submit } = useEnableSync(perform);
  return (
    <form onSubmit={submit}>
      <Field label="復旧キー">
        <input
          type="password"
          autoComplete="off"
          required
          value={key}
          onChange={changeKey}
          disabled={busy}
        />
      </Field>
      <Button label="パスキーを設定して同期" type="submit" variant="primary" busy={busy} />
    </form>
  );
}

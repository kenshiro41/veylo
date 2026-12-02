import { type ChangeEvent, type SubmitEvent, useState } from "react";
import {
  isCloudAccount,
  migrateLegacyLocalVault,
  openVault,
  useVault,
} from "@/application/vault.client";
import { GateHeading } from "@/ui/account/gate-views.client";
import type { useAsyncAction } from "@/ui/hooks/use-async-action";
import { Button } from "@/ui/primitives/button.client";
import { Field } from "@/ui/primitives/field.client";
import { Notice } from "@/ui/primitives/notice.client";
import { RecoveryKeyField } from "@/ui/recovery-key-field.client";
import styles from "@/ui/account/gate.module.css";

const secretLabels = {
  recover: {
    title: "アクセスを回復する",
    field: "復旧キー",
    action: "保管庫を解除",
  },
  migrate: {
    title: "パスキーへ移行する",
    field: "復旧キー",
    action: "パスキーを設定して開く",
  },
};

function useSecretForm(mode: keyof typeof secretLabels, action: ReturnType<typeof useAsyncAction>) {
  const migrating = mode === "migrate";
  const [secret, setSecret] = useState("");
  const [passkeyName, setPasskeyName] = useState("");
  const { busy, perform } = action;
  const submit = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    const label = passkeyName.trim() || undefined;
    return perform(() =>
      migrating ? migrateLegacyLocalVault(secret, label, label) : openVault(secret),
    );
  };
  const changeSecret = (event: ChangeEvent<HTMLInputElement>) => setSecret(event.target.value);
  const changePasskeyName = (event: ChangeEvent<HTMLInputElement>) =>
    setPasskeyName(event.target.value);
  return {
    migrating,
    secret,
    passkeyName,
    busy,
    submit,
    changeSecret,
    changePasskeyName,
  };
}

export function SecretForm({
  mode,
  action,
  keyUpdate,
  focusOnMount,
}: {
  mode: "recover" | "migrate";
  action: ReturnType<typeof useAsyncAction>;
  keyUpdate: boolean;
  focusOnMount: boolean;
}) {
  const labels = secretLabels[mode];
  const cloud = useVault(isCloudAccount);
  const { migrating, secret, passkeyName, busy, submit, changeSecret, changePasskeyName } =
    useSecretForm(mode, action);
  return (
    <>
      <GateHeading focusOnMount={focusOnMount}>{labels.title}</GateHeading>
      {migrating ? (
        <p className={styles.description}>
          旧形式のローカル保管庫です。復旧キーを入力し、この端末用のパスキーを設定してください。
        </p>
      ) : (
        <p className={styles.description}>
          {cloud
            ? "この端末に保存済みのデータを開きます。クラウド同期を再開するには、オンラインで同じアカウントのパスキーが必要です。"
            : "復旧キーで、この端末に保存済みの保管庫を開きます。"}
        </p>
      )}
      {keyUpdate && <Notice>新しい鍵で解除すると同期を再開できます。</Notice>}
      <form className={styles.form} onSubmit={submit}>
        <RecoveryKeyField
          label={labels.field}
          required
          value={secret}
          onChange={changeSecret}
          disabled={busy}
        />
        {migrating && (
          <Field label="アカウント表示名（任意）">
            <input
              value={passkeyName}
              onChange={changePasskeyName}
              placeholder="例: 仕事用メモ"
              maxLength={100}
              disabled={busy}
            />
          </Field>
        )}
        <Button label={labels.action} variant="primary" type="submit" busy={busy} width="100%" />
      </form>
    </>
  );
}

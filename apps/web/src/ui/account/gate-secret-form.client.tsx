import { Button } from "@astryxdesign/core/Button";
import { type ChangeEvent, type SubmitEvent, useState } from "react";
import { migrateLegacyLocalVault, openVault } from "@/application/vault.client";
import { Field } from "@/ui/components.client";
import type { useAsyncAction } from "@/ui/hooks/use-async-action";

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
  focusHeading,
}: {
  mode: "recover" | "migrate";
  action: ReturnType<typeof useAsyncAction>;
  keyUpdate: boolean;
  focusHeading: (heading: HTMLHeadingElement | null) => void;
}) {
  const labels = secretLabels[mode];
  const { migrating, secret, passkeyName, busy, submit, changeSecret, changePasskeyName } =
    useSecretForm(mode, action);
  return (
    <>
      <h2 ref={focusHeading} tabIndex={-1}>
        {labels.title}
      </h2>
      {migrating ? (
        <p>
          旧形式のローカル保管庫です。復旧キーを確認して、この端末用のパスキーを設定してください。
        </p>
      ) : (
        <p>この端末にあるデータを開きます。同期にはパスキーでログインしてください。</p>
      )}
      {keyUpdate && <p className="notice">新しい鍵で解除すると同期を再開できます。</p>}
      <form onSubmit={submit}>
        <Field label={labels.field}>
          <input
            type="password"
            required
            autoComplete="off"
            value={secret}
            onChange={changeSecret}
            disabled={busy}
          />
        </Field>
        {migrating && (
          <Field label="パスキーの表示名（任意）">
            <input
              value={passkeyName}
              onChange={changePasskeyName}
              placeholder="例: 仕事用メモ"
              maxLength={100}
              disabled={busy}
            />
          </Field>
        )}
        <Button
          label={labels.action}
          variant="primary"
          type="submit"
          isLoading={busy}
          width="100%"
        />
      </form>
    </>
  );
}

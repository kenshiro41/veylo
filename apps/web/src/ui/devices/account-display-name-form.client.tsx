import { type ChangeEvent, type ComponentProps, type SubmitEvent, useState } from "react";
import { connect, updateAccountDisplayName, useVault } from "@/application/vault.client";
import { useAsyncAction } from "@/ui/hooks/use-async-action";
import { Button } from "@/ui/primitives/button.client";
import { Field } from "@/ui/primitives/field.client";
import { MAX_ACCOUNT_DISPLAY_NAME_LENGTH } from "@veylo/shared";
import styles from "@/ui/primitives/surface.module.css";

function displayNameStatusMessage(result: "updated" | "unsupported" | "failed") {
  if (result === "updated") return "アカウント表示名を更新しました";
  if (result === "unsupported")
    return "アカウント表示名を保存しました（このブラウザでは既存パスキーへの自動反映に未対応です）";
  return "アカウント表示名を保存しました（既存パスキーへの自動反映に失敗しました）";
}

function useAccountDisplayNameForm(currentName: string) {
  const [draft, setDraft] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState("");
  const { busy, perform } = useAsyncAction();
  const name = draft ?? currentName;
  const changeName = (e: ChangeEvent<HTMLInputElement>) => setDraft(e.target.value);
  const submit = (e: SubmitEvent<HTMLFormElement>) => {
    e.preventDefault();
    setStatusMessage("");
    return perform(
      () => updateAccountDisplayName(name),
      "",
      (result) => {
        setDraft(null);
        setStatusMessage(displayNameStatusMessage(result));
      },
    );
  };
  return { name, statusMessage, busy, changeName, submit };
}

function AccountDisplayNameFormInner({
  currentName,
  disabled,
}: {
  currentName: string;
  disabled: boolean;
}) {
  const { name, statusMessage, busy, changeName, submit } = useAccountDisplayNameForm(currentName);
  return (
    <form onSubmit={submit}>
      <Field label="アカウント表示名">
        <input
          value={name}
          onChange={changeName}
          placeholder="例: 仕事用"
          maxLength={MAX_ACCOUNT_DISPLAY_NAME_LENGTH}
          autoComplete="off"
          spellCheck={false}
          required
          disabled={busy || disabled}
        />
      </Field>
      <Button label="表示名を保存" type="submit" busy={busy} disabled={disabled} />
      {statusMessage && <output className={styles.success}>{statusMessage}</output>}
    </form>
  );
}

export function AccountDisplayNameForm({ disabled }: { disabled: boolean }) {
  const accountId = useVault((state) => state.accountId ?? "");
  const currentName = useVault((state) => state.accountDisplayName ?? "");
  return (
    <AccountDisplayNameFormInner key={accountId} currentName={currentName} disabled={disabled} />
  );
}

function useEnableSync(perform: ReturnType<typeof useAsyncAction>["perform"]) {
  const [key, setKey] = useState("");
  const [displayName, setDisplayName] = useState("");
  const changeKey: NonNullable<ComponentProps<"input">["onChange"]> = (event) =>
    setKey(event.target.value);
  const changeDisplayName = (event: ChangeEvent<HTMLInputElement>) =>
    setDisplayName(event.target.value);
  const clearFields = () => {
    setKey("");
    setDisplayName("");
  };
  const submit = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    return perform(
      () => connect("register", key, undefined, displayName.trim() || undefined),
      "パスキーを登録しました",
      clearFields,
    );
  };
  return { key, displayName, changeKey, changeDisplayName, submit };
}

export function EnableSync({
  busy,
  perform,
}: {
  busy: boolean;
  perform: ReturnType<typeof useAsyncAction>["perform"];
}) {
  const { key, displayName, changeKey, changeDisplayName, submit } = useEnableSync(perform);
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
      <Field label="ユーザー名（任意）">
        <input
          value={displayName}
          onChange={changeDisplayName}
          placeholder="例: 仕事用"
          maxLength={MAX_ACCOUNT_DISPLAY_NAME_LENGTH}
          autoComplete="off"
          spellCheck={false}
          disabled={busy}
        />
      </Field>
      <Button label="パスキーを設定して同期" type="submit" variant="primary" busy={busy} />
    </form>
  );
}

import { Button } from "@astryxdesign/core/Button";
import { type ChangeEvent, type RefObject, type SubmitEvent, useState } from "react";
import { createVault, openVault } from "@/application/vault.client";
import { Field } from "@/ui/components.client";
import type { useAsyncAction } from "@/ui/hooks/use-async-action";

const secretLabels = {
  local: {
    title: "この端末で使う",
    field: "マスターパスワード",
    action: "保管庫をつくる",
    autoComplete: "new-password",
  },
  password: {
    title: "保管庫を開く",
    field: "マスターパスワード",
    action: "保管庫を解除",
    autoComplete: "current-password",
  },
  recover: {
    title: "アクセスを回復する",
    field: "復旧キー",
    action: "保管庫を解除",
    autoComplete: "off",
  },
};

function useSecretForm(
  mode: keyof typeof secretLabels,
  action: ReturnType<typeof useAsyncAction>,
  onCreated: (key: string) => void,
) {
  const creating = mode === "local";
  const recovering = mode === "recover";
  const [secret, setSecret] = useState("");
  const [confirm, setConfirm] = useState("");
  const [localOnly, setLocalOnly] = useState(false);
  const { busy, perform } = action;
  const submit = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    return perform(async () => {
      if (creating) {
        if (secret !== confirm) throw new Error("パスワードが一致しません");
        onCreated(await createVault(secret));
      } else await openVault(secret, recovering, localOnly);
    });
  };
  const changeSecret = (event: ChangeEvent<HTMLInputElement>) => setSecret(event.target.value);
  const changeConfirm = (event: ChangeEvent<HTMLInputElement>) => setConfirm(event.target.value);
  const changeLocalOnly = (event: ChangeEvent<HTMLInputElement>) =>
    setLocalOnly(event.target.checked);
  return {
    creating,
    recovering,
    secret,
    confirm,
    localOnly,
    busy,
    submit,
    changeSecret,
    changeConfirm,
    changeLocalOnly,
  };
}
export function SecretForm({
  mode,
  action,
  onCreated,
  keyUpdate,
  legacyUpdate,
  headingRef,
}: {
  mode: "password" | "local" | "recover";
  action: ReturnType<typeof useAsyncAction>;
  onCreated: (key: string) => void;
  keyUpdate: boolean;
  legacyUpdate: boolean;
  headingRef: RefObject<HTMLHeadingElement | null>;
}) {
  const labels = secretLabels[mode];
  const {
    creating,
    recovering,
    secret,
    confirm,
    localOnly,
    busy,
    submit,
    changeSecret,
    changeConfirm,
    changeLocalOnly,
  } = useSecretForm(mode, action, onCreated);
  return (
    <>
      <h2 ref={headingRef} tabIndex={-1}>
        {labels.title}
      </h2>
      {recovering && (
        <p className="gate-description">
          この端末にあるデータを開きます。同期にはパスキーでログインしてください。
        </p>
      )}
      {keyUpdate && <p className="notice">新しい鍵で解除すると同期を再開できます。</p>}
      <form onSubmit={submit}>
        <Field label={labels.field}>
          <input
            type="password"
            required
            autoComplete={labels.autoComplete}
            minLength={creating ? 12 : undefined}
            value={secret}
            onChange={changeSecret}
          />
        </Field>
        {creating && (
          <Field label="マスターパスワード（確認）">
            <input
              type="password"
              required
              autoComplete="new-password"
              minLength={12}
              value={confirm}
              onChange={changeConfirm}
            />
          </Field>
        )}
        {legacyUpdate && (
          <label className="checkbox">
            <input type="checkbox" checked={localOnly} onChange={changeLocalOnly} />
            端末に保存済みの鍵で解除する
          </label>
        )}
        <Button
          label={labels.action}
          variant="primary"
          type="submit"
          size="lg"
          isLoading={busy}
          width="100%"
        />
      </form>
    </>
  );
}

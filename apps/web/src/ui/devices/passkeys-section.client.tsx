import { Button } from "@astryxdesign/core/Button";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { type ChangeEvent, type ComponentProps, type SubmitEvent, useState } from "react";
import {
  addPasskey,
  connect,
  migrateToPasskey,
  registerRecoveryKey,
  revokePasskey,
  updateAccountDisplayName,
  useVault,
} from "@/application/vault.client";
import { Field } from "@/ui/components.client";
import { run, useAsyncAction } from "@/ui/hooks/use-async-action";
import { queryKeys } from "@/ui/query-client";
import { api } from "@veylo/api-client";
import { MAX_ACCOUNT_DISPLAY_NAME_LENGTH, type PasskeySummary } from "@veylo/shared";

function useRecoveryConfirmation(action: (key: string) => Promise<unknown>, success: string) {
  const [key, setKey] = useState("");
  const { perform, busy, message } = useAsyncAction();
  const changeKey: NonNullable<ComponentProps<"input">["onChange"]> = (event) =>
    setKey(event.target.value);
  const clear = () => setKey("");
  const submit = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    return perform(() => action(key), success, clear);
  };
  return { key, busy, message, changeKey, submit };
}

export function RecoveryConfirmation({
  label,
  action,
  success,
  disabled,
}: {
  label: string;
  action: (key: string) => Promise<unknown>;
  success: string;
  disabled?: boolean;
}) {
  const { key, busy, message, changeKey, submit } = useRecoveryConfirmation(action, success);
  return (
    <form onSubmit={submit}>
      <Field label="復旧キー">
        <input
          type="password"
          autoComplete="off"
          required
          value={key}
          onChange={changeKey}
          disabled={busy || disabled}
        />
      </Field>
      <Button
        label={label}
        type="submit"
        variant="primary"
        isLoading={busy}
        isDisabled={disabled}
      />
      {message && <output className="success">{message}</output>}
    </form>
  );
}

function formatPasskeyLabel(entry: PasskeySummary) {
  const name = entry.name?.trim() || entry.id.slice(-8);
  const access = entry.unlocks ? "保管庫を開けます" : "ログイン用";
  const kind =
    entry.deviceType === "multiDevice"
      ? " · 同期型"
      : entry.deviceType === "singleDevice"
        ? " · 端末固有"
        : "";
  return `${name} · ${access}${kind}`;
}

function useRegisteredPasskeys() {
  const userId = useVault((state) => state.session?.userId);
  const deviceId = useVault((state) => state.session?.deviceId);
  const { busy: actionBusy, perform } = useAsyncAction();
  const [opened, setOpened] = useState(false);
  const passkeysQuery = useQuery({
    queryKey: queryKeys.passkeys(userId, deviceId),
    queryFn: ({ signal }) => api.v1.auth.passkeys.list(signal),
    enabled: opened,
  });
  const load = () => {
    if (!opened) {
      setOpened(true);
      return;
    }
    run(() => passkeysQuery.refetch());
  };
  const entries = passkeysQuery.data;
  const rows = entries?.map((entry) => ({
    id: entry.id,
    label: formatPasskeyLabel(entry),
    revoke: () =>
      perform(async () => {
        await revokePasskey(entry.id);
        if (useVault.getState().session) await passkeysQuery.refetch();
      }),
    disabled: entries.length < 2,
  }));
  return { rows, busy: actionBusy || passkeysQuery.isFetching, load };
}

function RegisteredPasskeys() {
  const { rows, busy, load } = useRegisteredPasskeys();
  if (!rows) return <Button label="パスキーの一覧を表示" onClick={load} isLoading={busy} />;
  return (
    <ul>
      {rows.map(({ id, label, revoke, disabled }) => (
        <li key={id} className="device-row">
          <span>{label}</span>
          <Button
            label="パスキーを失効"
            size="sm"
            onClick={revoke}
            isLoading={busy}
            isDisabled={disabled}
          />
        </li>
      ))}
    </ul>
  );
}

function displayNameStatusMessage(result: "updated" | "unsupported" | "failed") {
  if (result === "updated") return "アカウント表示名を更新しました";
  if (result === "unsupported")
    return "アカウント表示名を保存しました（このブラウザでは既存パスキーへの自動反映に未対応です）";
  return "アカウント表示名を保存しました（既存パスキーへの自動反映に失敗しました）";
}

function useAccountDisplayNameForm(initialName: string) {
  const [name, setName] = useState(initialName);
  const [statusMessage, setStatusMessage] = useState("");
  const { busy, perform } = useAsyncAction();
  const changeName = (e: ChangeEvent<HTMLInputElement>) => setName(e.target.value);
  const submit = (e: SubmitEvent<HTMLFormElement>) => {
    e.preventDefault();
    setStatusMessage("");
    return perform(
      () => updateAccountDisplayName(name),
      "",
      (result) => setStatusMessage(displayNameStatusMessage(result)),
    );
  };
  return { name, statusMessage, busy, changeName, submit };
}

function AccountDisplayNameFormInner({
  initialName,
  disabled,
}: {
  initialName: string;
  disabled: boolean;
}) {
  const { name, statusMessage, busy, changeName, submit } = useAccountDisplayNameForm(initialName);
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
      <Button label="表示名を保存" type="submit" isLoading={busy} isDisabled={disabled} />
      {statusMessage && <output className="success">{statusMessage}</output>}
    </form>
  );
}

function AccountDisplayNameForm({ disabled }: { disabled: boolean }) {
  const currentName = useVault((state) => state.accountDisplayName ?? "");
  return (
    <AccountDisplayNameFormInner key={currentName} initialName={currentName} disabled={disabled} />
  );
}

function useSparePasskeyForm() {
  const userId = useVault((state) => state.session?.userId);
  const deviceId = useVault((state) => state.session?.deviceId);
  const queryClient = useQueryClient();
  const [name, setName] = useState("");
  const { busy, message, perform } = useAsyncAction();
  const changeName = (e: ChangeEvent<HTMLInputElement>) => setName(e.target.value);
  const submit = (e: SubmitEvent<HTMLFormElement>) => {
    e.preventDefault();
    return perform(
      async () => {
        await addPasskey(undefined, name.trim() || undefined);
        await queryClient.invalidateQueries({
          queryKey: queryKeys.passkeys(userId, deviceId),
        });
      },
      "予備のパスキーを登録しました",
      () => setName(""),
    );
  };
  return { name, busy, message, changeName, submit };
}

function SparePasskeyForm({ disabled }: { disabled: boolean }) {
  const { name, busy, message, changeName, submit } = useSparePasskeyForm();
  return (
    <form onSubmit={submit}>
      <Field label="パスキー名（任意）">
        <input
          value={name}
          onChange={changeName}
          placeholder="例: 会社のノートPC"
          maxLength={100}
          disabled={busy || disabled}
        />
      </Field>
      <Button label="予備のパスキーを登録" type="submit" isLoading={busy} isDisabled={disabled} />
      {message && <output className="success">{message}</output>}
    </form>
  );
}

export function PasskeySettings({
  registerSpare,
  busy,
}: {
  registerSpare: () => Promise<void>;
  busy: boolean;
}) {
  const hasAccess = useVault((state) => !!state.bundle?.passkeyAccess);
  const hasRecoveryKey = useVault((state) => state.session?.hasRecoveryKey);
  return (
    <details className="gate-options">
      <summary>パスキーを管理</summary>
      <AccountDisplayNameForm disabled={busy} />
      {hasAccess ? (
        <>
          <SparePasskeyForm disabled={busy} />
          {hasRecoveryKey === false && (
            <details>
              <summary>全端末喪失時の復旧を有効化</summary>
              <RecoveryConfirmation
                label="復旧用認証鍵を登録"
                action={registerRecoveryKey}
                success="復旧用認証鍵を登録しました"
              />
            </details>
          )}
          <details>
            <summary>登録済みのパスキーに保管庫の解除を追加</summary>
            <RecoveryConfirmation
              label="このパスキーで解除できるようにする"
              action={migrateToPasskey}
              success="パスキーで解除できます"
            />
          </details>
        </>
      ) : (
        <Button label="予備のパスキーを登録" isLoading={busy} onClick={registerSpare} />
      )}
      <RegisteredPasskeys />
    </details>
  );
}

export function PasskeyMigration() {
  const hasAccess = useVault((state) => !!state.bundle?.passkeyAccess);
  if (hasAccess) return <p>パスキーでログインすると、保管庫も開きます。</p>;
  return (
    <RecoveryConfirmation
      label="パスキーだけで開けるようにする"
      action={migrateToPasskey}
      success="パスキーで解除できます"
    />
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
      <Button label="パスキーを設定して同期" type="submit" variant="primary" isLoading={busy} />
    </form>
  );
}

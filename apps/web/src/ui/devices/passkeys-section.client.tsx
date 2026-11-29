import { useQuery, useQueryClient } from "@tanstack/react-query";
import { type ChangeEvent, type ComponentProps, type SubmitEvent, useState } from "react";
import {
  addPasskey,
  listLocalPasskeys,
  migrateToPasskey,
  registerRecoveryKey,
  revokePasskey,
  useVault,
} from "@/application/vault.client";
import { AccountDisplayNameForm } from "@/ui/devices/account-display-name-form.client";
import { run, useAsyncAction } from "@/ui/hooks/use-async-action";
import { Button } from "@/ui/primitives/button.client";
import { Field } from "@/ui/primitives/field.client";
import { queryKeys } from "@/ui/query-client";
import { api } from "@veylo/api-client";
import { type PasskeySummary } from "@veylo/shared";
import deviceStyles from "@/ui/devices/devices.module.css";
import styles from "@/ui/primitives/surface.module.css";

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

function RecoveryConfirmation({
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
      <Button label={label} type="submit" variant="primary" busy={busy} disabled={disabled} />
      {message && <output className={styles.success}>{message}</output>}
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
  if (!rows)
    return (
      <div className={styles.actions}>
        <Button label="パスキーの一覧を表示" onClick={load} busy={busy} />
      </div>
    );
  return (
    <ul className={deviceStyles.list}>
      {rows.map(({ id, label, revoke, disabled }) => (
        <li key={id} className={deviceStyles.row}>
          <span className={deviceStyles.body}>{label}</span>
          <Button
            label="パスキーを失効"
            size="sm"
            onClick={revoke}
            busy={busy}
            disabled={disabled}
          />
        </li>
      ))}
    </ul>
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
      <Button label="予備のパスキーを登録" type="submit" busy={busy} disabled={disabled} />
      {message && <output className={styles.success}>{message}</output>}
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
    <details className={styles.disclosure}>
      <summary>パスキーを管理</summary>
      <AccountDisplayNameForm disabled={busy} />
      {hasAccess ? (
        <>
          <SparePasskeyForm disabled={busy} />
          {hasRecoveryKey === false && (
            <details className={styles.disclosure}>
              <summary>全端末喪失時の復旧を有効化</summary>
              <RecoveryConfirmation
                label="復旧用認証鍵を登録"
                action={registerRecoveryKey}
                success="復旧用認証鍵を登録しました"
              />
            </details>
          )}
          <details className={styles.disclosure}>
            <summary>登録済みのパスキーに保管庫の解除を追加</summary>
            <RecoveryConfirmation
              label="このパスキーで解除できるようにする"
              action={migrateToPasskey}
              success="パスキーで解除できます"
            />
          </details>
        </>
      ) : (
        <Button label="予備のパスキーを登録" busy={busy} onClick={registerSpare} />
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

function useLocalPasskeyManager() {
  const accountId = useVault((state) => state.accountId);
  const queryClient = useQueryClient();
  const [name, setName] = useState("");
  const [recoveryKey, setRecoveryKey] = useState("");
  const [opened, setOpened] = useState(false);
  const { busy: actionBusy, message, perform } = useAsyncAction();
  const listQuery = useQuery({
    queryKey: queryKeys.localPasskeys(accountId),
    queryFn: () => listLocalPasskeys(),
    enabled: opened,
  });
  const changeName = (e: ChangeEvent<HTMLInputElement>) => setName(e.target.value);
  const changeRecoveryKey = (e: ChangeEvent<HTMLInputElement>) => setRecoveryKey(e.target.value);
  const submit = (e: SubmitEvent<HTMLFormElement>) => {
    e.preventDefault();
    return perform(
      async () => {
        await addPasskey(recoveryKey.trim() || undefined, name.trim() || undefined);
        await queryClient.invalidateQueries({ queryKey: queryKeys.localPasskeys(accountId) });
      },
      "予備のパスキーを登録しました",
      () => {
        setName("");
        setRecoveryKey("");
      },
    );
  };
  const load = () => {
    if (!opened) {
      setOpened(true);
      return;
    }
    run(() => listQuery.refetch());
  };
  const entries = listQuery.data;
  const rows = entries?.map((entry) => ({
    id: entry.id,
    label: formatPasskeyLabel(entry),
    revoke: () =>
      perform(async () => {
        await revokePasskey(entry.id);
        await listQuery.refetch();
      }),
    disabled: entries.length < 2,
  }));
  return {
    name,
    recoveryKey,
    changeName,
    changeRecoveryKey,
    submit,
    rows,
    load,
    busy: actionBusy || listQuery.isFetching,
    message,
  };
}

export function LocalPasskeySettings({ busy }: { busy: boolean }) {
  const model = useLocalPasskeyManager();
  const isBusy = busy || model.busy;
  return (
    <details className={styles.disclosure}>
      <summary>この端末のパスキーを管理</summary>
      <form onSubmit={model.submit}>
        <Field label="パスキー名（任意）">
          <input
            value={model.name}
            onChange={model.changeName}
            placeholder="例: 予備のセキュリティキー"
            maxLength={100}
            disabled={isBusy}
          />
        </Field>
        <Field label="復旧キー（パスキー紛失後の再登録時のみ）">
          <input
            type="password"
            autoComplete="off"
            value={model.recoveryKey}
            onChange={model.changeRecoveryKey}
            disabled={isBusy}
          />
        </Field>
        <Button label="予備のパスキーを追加" type="submit" busy={isBusy} />
        {model.message && <output className={styles.success}>{model.message}</output>}
      </form>
      {!model.rows ? (
        <div className={styles.actions}>
          <Button label="登録済みパスキーを表示" onClick={model.load} busy={isBusy} />
        </div>
      ) : (
        <ul className={deviceStyles.list}>
          {model.rows.map(({ id, label, revoke, disabled }) => (
            <li key={id} className={deviceStyles.row}>
              <span className={deviceStyles.body}>{label}</span>
              <Button
                label="パスキーを失効"
                size="sm"
                onClick={revoke}
                busy={isBusy}
                disabled={disabled}
              />
            </li>
          ))}
        </ul>
      )}
    </details>
  );
}

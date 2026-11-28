import { type ChangeEvent, useEffect, useRef, useState } from "react";
import { RegistrationIncompleteError } from "@/application/account/passkeys.client";
import { createLocalVault, createSyncedVault } from "@/application/vault.client";
import { InlineTurnstileSlot } from "@/ui/account/turnstile.client";
import { type useAsyncAction } from "@/ui/hooks/use-async-action";
import { Button } from "@/ui/primitives/button.client";
import { Field } from "@/ui/primitives/field.client";
import { Modal } from "@/ui/vault-dialog.client";
import { api } from "@veylo/api-client";

export type Setup = { kind: "local" | "sync"; recoveryKey: string };
type Clearance = "checking" | "ready" | "failed";

function useSetupClearance(kind: Setup["kind"]) {
  const [status, setStatus] = useState<Clearance>(kind === "sync" ? "checking" : "ready");
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (kind !== "sync") return;
    const controller = new AbortController();
    const update = (next: Clearance) => {
      if (!controller.signal.aborted) setStatus(next);
    };
    api.v1.turnstile.status(controller.signal).then(
      () => update("ready"),
      () => update("failed"),
    );
    return () => controller.abort();
  }, [kind, attempt]);
  const retry = () => {
    setStatus("checking");
    setAttempt((current) => current + 1);
  };
  return { status, retry };
}

function useSetupForm(setup: Setup, action: ReturnType<typeof useAsyncAction>, close: () => void) {
  const [passkeyLabel, setPasskeyLabel] = useState("");
  const clearance = useSetupClearance(setup.kind);
  const [incomplete, setIncomplete] = useState<RegistrationIncompleteError["outcome"]>();
  const registration = useRef<AbortController | undefined>(undefined);
  useEffect(() => () => registration.current?.abort(), []);
  const changePasskeyLabel = (event: ChangeEvent<HTMLInputElement>) =>
    setPasskeyLabel(event.target.value);
  const finishSetup = () => {
    if (clearance.status !== "ready" || incomplete) return;
    const label = passkeyLabel.trim() || undefined;
    return action.perform(
      async () => {
        if (setup.kind === "local")
          return createLocalVault(setup.recoveryKey, { passkeyName: label, accountLabel: label });
        const controller = new AbortController();
        registration.current = controller;
        try {
          await createSyncedVault(setup.recoveryKey, label, label, controller.signal);
        } catch (error) {
          if (error instanceof RegistrationIncompleteError) setIncomplete(error.outcome);
          throw error;
        } finally {
          registration.current = undefined;
        }
      },
      "",
      close,
    );
  };
  return { clearance, passkeyLabel, changePasskeyLabel, finishSetup, incomplete };
}

export function GateSetupDialog({
  setup,
  action,
  close,
  leaveIncomplete,
}: {
  setup: Setup;
  action: ReturnType<typeof useAsyncAction>;
  close: () => void;
  leaveIncomplete: () => void;
}) {
  const { clearance, passkeyLabel, changePasskeyLabel, finishSetup, incomplete } = useSetupForm(
    setup,
    action,
    close,
  );
  return (
    <Modal
      title="復旧キーを保管してください"
      close={close}
      dismissible={!action.busy && !incomplete}
    >
      <p>パスキーを失ったときに、保存済みのデータを開くために使います。</p>
      <code className="recovery-key">{setup.recoveryKey}</code>
      <Field label="パスキーの表示名（任意）">
        <input
          value={passkeyLabel}
          onChange={changePasskeyLabel}
          placeholder="例: 仕事用メモ / 自宅PC"
          maxLength={100}
          disabled={action.busy}
        />
      </Field>
      {setup.kind === "sync" && <InlineTurnstileSlot />}
      {clearance.status === "checking" && <p role="status">安全確認中…</p>}
      {clearance.status === "failed" && (
        <>
          <p role="status">安全確認を完了できませんでした。</p>
          <Button label="安全確認を再試行" onClick={clearance.retry} disabled={action.busy} />
        </>
      )}
      {incomplete ? (
        <IncompleteRegistration outcome={incomplete} close={leaveIncomplete} />
      ) : (
        <Button
          label="保管したのでパスキーを設定"
          variant="primary"
          busy={action.busy}
          disabled={clearance.status !== "ready"}
          onClick={finishSetup}
        />
      )}
    </Modal>
  );
}

function IncompleteRegistration({
  outcome,
  close,
}: {
  outcome: RegistrationIncompleteError["outcome"];
  close: () => void;
}) {
  return (
    <>
      <p role="status">
        {outcome === "unregistered"
          ? "今回作成したパスキーはサーバーに登録されていません。認証器に残っている場合は削除してから新規登録してください。"
          : "登録が完了している可能性があります。パスキーを削除せず、既存アカウントでログインして確認してください。復旧キーは保管してください。"}
      </p>
      <Button label="登録画面を閉じる" onClick={close} />
    </>
  );
}

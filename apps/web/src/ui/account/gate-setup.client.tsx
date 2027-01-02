import { type ChangeEvent, useEffect, useRef, useState } from "react";
import {
  RegistrationIncompleteError,
  type RegistrationStage,
} from "@/application/account/passkeys.client";
import { createLocalVault, createSyncedVault, errorMessage } from "@/application/vault.client";
import { InlineTurnstileSlot } from "@/ui/account/turnstile.client";
import { type useAsyncAction } from "@/ui/hooks/use-async-action";
import { Button } from "@/ui/primitives/button.client";
import { Field } from "@/ui/primitives/field.client";
import { Modal } from "@/ui/vault-dialog.client";
import { api, isTurnstileFailure } from "@veylo/api-client";
import { MAX_ACCOUNT_DISPLAY_NAME_LENGTH } from "@veylo/shared";
import styles from "@/ui/account/gate.module.css";

export type Setup = { kind: "local" | "sync"; recoveryKey: string };
type SetupPhase =
  | { kind: "checking" | "clearance-failed" | "preparing" | RegistrationStage }
  | { kind: "ready"; message?: string }
  | { kind: "incomplete"; outcome: RegistrationIncompleteError["outcome"] };

function registrationFailure(error: unknown): SetupPhase {
  if (error instanceof RegistrationIncompleteError) {
    return { kind: "incomplete", outcome: error.outcome };
  }
  if (isTurnstileFailure(error)) return { kind: "clearance-failed" };
  return { kind: "ready", message: errorMessage(error) };
}

function useSetupPhase(kind: Setup["kind"]) {
  const [phase, setPhase] = useState<SetupPhase>({
    kind: kind === "sync" ? "checking" : "ready",
  });
  useEffect(() => {
    if (phase.kind !== "checking") return;
    const controller = new AbortController();
    const update = (next: SetupPhase) => {
      if (!controller.signal.aborted) setPhase(next);
    };
    api.v1.turnstile.status(controller.signal).then(
      () => update({ kind: "ready" }),
      () => update({ kind: "clearance-failed" }),
    );
    return () => controller.abort();
  }, [phase.kind]);
  return { phase, setPhase };
}

function useSetupForm(setup: Setup, action: ReturnType<typeof useAsyncAction>, close: () => void) {
  const [passkeyLabel, setPasskeyLabel] = useState("");
  const { phase, setPhase } = useSetupPhase(setup.kind);
  const registration = useRef<AbortController | undefined>(undefined);
  useEffect(() => () => registration.current?.abort(), []);
  const changePasskeyLabel = (event: ChangeEvent<HTMLInputElement>) =>
    setPasskeyLabel(event.target.value);
  const retry = () => setPhase({ kind: "checking" });
  const cancelPreparation = () =>
    registration.current?.abort(new DOMException("登録の準備を中止しました", "AbortError"));
  const finishSetup = () => {
    if (phase.kind !== "ready") return;
    const label = passkeyLabel.trim() || undefined;
    if (setup.kind === "local") {
      return action.perform(
        () => createLocalVault(setup.recoveryKey, { passkeyName: label, accountLabel: label }),
        "",
        close,
      );
    }
    return action.perform(
      async () => {
        const controller = new AbortController();
        registration.current = controller;
        setPhase({ kind: "preparing" });
        try {
          await createSyncedVault(setup.recoveryKey, undefined, label, {
            signal: controller.signal,
            onStage: (kind) => setPhase({ kind }),
          });
        } finally {
          registration.current = undefined;
        }
      },
      "",
      close,
      (error) => setPhase(registrationFailure(error)),
    );
  };
  return { phase, retry, cancelPreparation, passkeyLabel, changePasskeyLabel, finishSetup };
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
  const form = useSetupForm(setup, action, close);
  const { phase, passkeyLabel, changePasskeyLabel } = form;
  const dismissible = !action.busy && phase.kind !== "incomplete";
  return (
    <Modal title="復旧キーを保管してください" close={close} dismissible={dismissible}>
      <p>
        {setup.kind === "local"
          ? "パスキーが使えないときに、この端末の保管庫を開くための復旧キーです。この端末だけで使う場合は、オフラインで開けるパスキーが必要です。"
          : "非常時にデータを開くための復旧キーです。同期アカウントへのアクセスの復旧には、同じアカウントのパスキーも必要です。"}
      </p>
      <code className={styles.recoveryKey} data-testid="recovery-key">
        {setup.recoveryKey}
      </code>
      <p>コピーする場合は、共有先やクリップボードの履歴に復旧キーを残さないようにしてください。</p>
      {setup.kind === "sync" && <InlineTurnstileSlot />}
      <SetupControls form={form} busy={action.busy} leaveIncomplete={leaveIncomplete} />
      <Field label="アカウント表示名（任意）">
        <input
          value={passkeyLabel}
          onChange={changePasskeyLabel}
          placeholder="例: 仕事用"
          maxLength={MAX_ACCOUNT_DISPLAY_NAME_LENGTH}
          disabled={action.busy}
        />
      </Field>
    </Modal>
  );
}

function SetupControls({
  form,
  busy,
  leaveIncomplete,
}: {
  form: ReturnType<typeof useSetupForm>;
  busy: boolean;
  leaveIncomplete: () => void;
}) {
  const { phase, retry, cancelPreparation, finishSetup } = form;
  if (phase.kind === "incomplete") {
    return <IncompleteRegistration outcome={phase.outcome} close={leaveIncomplete} />;
  }
  return (
    <>
      {phase.kind === "checking" && <output>安全確認をしています…</output>}
      {phase.kind === "preparing" && (
        <>
          <output>登録を準備しています…</output>
          <Button label="登録準備を中止" onClick={cancelPreparation} />
        </>
      )}
      {phase.kind === "clearance-failed" && (
        <>
          <output>安全確認を完了できませんでした。</output>
          <Button label="安全確認を再試行" onClick={retry} disabled={busy} />
        </>
      )}
      {phase.kind === "ready" && phase.message && <output>{phase.message}</output>}
      <Button
        label="保管したのでパスキーを設定"
        variant="primary"
        busy={busy}
        disabled={phase.kind !== "ready"}
        onClick={finishSetup}
      />
    </>
  );
}

const outcomeMessages: Record<RegistrationIncompleteError["outcome"], string> = {
  unregistered:
    "今回作成したパスキーはサーバーに登録されていません。認証器に残っている場合は削除してから新規登録してください。",
  unknown:
    "登録が完了している可能性があります。パスキーは削除せず、復旧キーを保管したうえで「パスキーで開く」から確認してください。",
  registered:
    "アカウントは登録済みですが、この端末の設定を完了できませんでした。パスキーは削除せず、復旧キーを保管したうえで「パスキーで開く」から接続してください。",
};

function IncompleteRegistration({
  outcome,
  close,
}: {
  outcome: RegistrationIncompleteError["outcome"];
  close: () => void;
}) {
  return (
    <>
      <output>{outcomeMessages[outcome]}</output>
      <Button label="登録画面を閉じる" onClick={close} />
    </>
  );
}

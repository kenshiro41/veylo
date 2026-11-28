import { type ChangeEvent, useEffect, useRef, useState } from "react";
import {
  RegistrationIncompleteError,
  type RegistrationStage,
} from "@/application/account/passkeys.client";
import { createLocalVault, createSyncedVault, useVault } from "@/application/vault.client";
import { InlineTurnstileSlot } from "@/ui/account/turnstile.client";
import { type useAsyncAction } from "@/ui/hooks/use-async-action";
import { Button } from "@/ui/primitives/button.client";
import { Field } from "@/ui/primitives/field.client";
import { Modal } from "@/ui/vault-dialog.client";
import { api, isTurnstileFailure } from "@veylo/api-client";

export type Setup = { kind: "local" | "sync"; recoveryKey: string };
type SetupPhase =
  | { kind: "checking" | "failed" | "preparing" | RegistrationStage }
  | { kind: "ready"; registrationFailed?: boolean }
  | { kind: "incomplete"; outcome: RegistrationIncompleteError["outcome"] };

function registrationFailure(error: unknown): SetupPhase {
  if (error instanceof RegistrationIncompleteError)
    return { kind: "incomplete", outcome: error.outcome };
  if (isTurnstileFailure(error)) return { kind: "failed" };
  return { kind: "ready", registrationFailed: true };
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
      () => update({ kind: "failed" }),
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
  const cancelPreparation = () => registration.current?.abort();
  const finishSetup = () => {
    if (phase.kind !== "ready") return;
    const label = passkeyLabel.trim() || undefined;
    return action.perform(
      async () => {
        if (setup.kind === "local")
          return createLocalVault(setup.recoveryKey, { passkeyName: label, accountLabel: label });
        const controller = new AbortController();
        registration.current = controller;
        setPhase({ kind: "preparing" });
        try {
          await createSyncedVault(setup.recoveryKey, label, label, {
            signal: controller.signal,
            onStage: (kind) => setPhase({ kind }),
          });
        } catch (error) {
          setPhase(registrationFailure(error));
          throw error;
        } finally {
          registration.current = undefined;
        }
      },
      "",
      close,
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
      <SetupControls form={form} busy={action.busy} leaveIncomplete={leaveIncomplete} />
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
  const error = useVault((state) => state.error);
  if (phase.kind === "incomplete")
    return <IncompleteRegistration outcome={phase.outcome} close={leaveIncomplete} />;
  return (
    <>
      {phase.kind === "checking" && <output>安全確認中…</output>}
      {phase.kind === "preparing" && (
        <>
          <output>登録の準備中…</output>
          <Button label="登録準備を中止" onClick={cancelPreparation} />
        </>
      )}
      {phase.kind === "failed" && (
        <>
          <output>安全確認を完了できませんでした。</output>
          <Button label="安全確認を再試行" onClick={retry} disabled={busy} />
        </>
      )}
      {phase.kind === "ready" && phase.registrationFailed && (
        <output>{error || "登録を完了できませんでした。もう一度お試しください。"}</output>
      )}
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
    "登録が完了している可能性があります。パスキーを削除せず、既存アカウントでログインして確認してください。復旧キーは保管してください。",
  registered:
    "アカウントは登録済みですが、この端末の設定を完了できませんでした。パスキーを削除せず、復旧キーを保管して既存アカウントでログインしてください。",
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

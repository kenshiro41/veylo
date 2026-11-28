import { type ChangeEvent, useEffect, useState } from "react";
import { createLocalVault, createSyncedVault } from "@/application/vault.client";
import { InlineTurnstileSlot, isTurnstileFailure } from "@/ui/account/turnstile.client";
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
  const invalidate = () => setStatus("failed");
  return { status, retry, invalidate };
}

function useSetupForm(
  setup: Setup,
  action: ReturnType<typeof useAsyncAction>,
  close: () => void,
) {
  const [passkeyLabel, setPasskeyLabel] = useState("");
  const clearance = useSetupClearance(setup.kind);
  const changePasskeyLabel = (event: ChangeEvent<HTMLInputElement>) =>
    setPasskeyLabel(event.target.value);
  const finishSetup = () => {
    if (clearance.status !== "ready") return;
    const label = passkeyLabel.trim() || undefined;
    return action.perform(
      async () => {
        if (setup.kind === "local")
          return createLocalVault(setup.recoveryKey, { passkeyName: label, accountLabel: label });
        try {
          await createSyncedVault(setup.recoveryKey, label, label);
        } catch (error) {
          if (isTurnstileFailure(error)) clearance.invalidate();
          throw error;
        }
      },
      "",
      close,
    );
  };
  return { clearance, passkeyLabel, changePasskeyLabel, finishSetup };
}

export function GateSetupDialog({
  setup,
  action,
  close,
}: {
  setup: Setup;
  action: ReturnType<typeof useAsyncAction>;
  close: () => void;
}) {
  const { clearance, passkeyLabel, changePasskeyLabel, finishSetup } = useSetupForm(
    setup,
    action,
    close,
  );
  return (
    <Modal title="復旧キーを保管してください" close={close} dismissible={!action.busy}>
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
      <Button
        label="保管したのでパスキーを設定"
        variant="primary"
        busy={action.busy}
        disabled={clearance.status !== "ready"}
        onClick={finishSetup}
      />
    </Modal>
  );
}

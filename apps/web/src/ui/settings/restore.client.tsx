import { type SubmitEvent, type ComponentProps, useState } from "react";
import { assertBackupSize } from "@/application/backup/backup.client";
import { restore } from "@/application/vault.client";
import { useAsyncAction } from "@/ui/hooks/use-async-action";
import { type PanelFocus } from "@/ui/panel";
import { Button } from "@/ui/primitives/button.client";
import { Field } from "@/ui/primitives/field.client";
import { RecoveryKeyField } from "@/ui/recovery-key-field.client";
import { Modal } from "@/ui/vault-dialog.client";
function useRestoreDialogModel({ close }: { close: () => void }) {
  const { busy, perform } = useAsyncAction();
  const [recoveryKey, setRecoveryKey] = useState("");
  const [file, setFile] = useState<File>();
  const handleSubmit = (e: SubmitEvent<HTMLFormElement>) => {
    e.preventDefault();
    return perform(
      async () => {
        if (!file) throw new Error("ファイルを選択してください");
        assertBackupSize(file.size);
        await restore(await file.text(), recoveryKey);
      },
      "",
      close,
    );
  };
  const handleChange: NonNullable<ComponentProps<"input">["onChange"]> = (e) =>
    setFile(e.target.files?.[0]);
  const handleChange2: NonNullable<ComponentProps<"input">["onChange"]> = (e) =>
    setRecoveryKey(e.target.value);
  return {
    close,
    handleSubmit,
    handleChange,
    recoveryKey,
    handleChange2,
    busy,
  };
}
export default function RestoreDialog({
  close,
  finalFocus,
}: {
  close: () => void;
  finalFocus?: PanelFocus;
}) {
  const { handleSubmit, handleChange, recoveryKey, handleChange2, busy } = useRestoreDialogModel({
    close,
  });
  return (
    <Modal title="暗号化バックアップから復元" close={close} finalFocus={finalFocus}>
      <p>
        バックアップを検証し、この端末にないページや添付ファイルのみを追加します。現在の編集内容はそのまま保持されます。
      </p>
      <form onSubmit={handleSubmit}>
        <Field label="バックアップファイル">
          <input type="file" accept=".json,.veylo" required onChange={handleChange} />
        </Field>
        <RecoveryKeyField required value={recoveryKey} onChange={handleChange2} disabled={busy} />
        <Button label="検証して復元" type="submit" variant="primary" busy={busy} />
      </form>
    </Modal>
  );
}

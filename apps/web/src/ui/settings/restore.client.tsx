import { Button } from "@astryxdesign/core/Button";
import { type SubmitEvent, type ComponentProps, useState } from "react";
import { assertBackupSize } from "@/application/backup/backup.client";
import { restore } from "@/application/vault.client";
import { Field, Modal } from "@/ui/components.client";
import { useAsyncAction } from "@/ui/hooks/use-async-action";
function useRestoreDialogModel({ close }: { close: () => void }) {
  const { busy, perform } = useAsyncAction();
  const [password, setPassword] = useState("");
  const [recovery, setRecovery] = useState(false);
  const [file, setFile] = useState<File>();
  const handleSubmit = (e: SubmitEvent<HTMLFormElement>) => {
    e.preventDefault();
    return perform(
      async () => {
        if (!file) throw new Error("ファイルを選択してください");
        assertBackupSize(file.size);
        await restore(await file.text(), password, recovery);
      },
      "",
      close,
    );
  };
  const handleChange: NonNullable<ComponentProps<"input">["onChange"]> = (e) =>
    setFile(e.target.files?.[0]);
  const handleChange2: NonNullable<ComponentProps<"input">["onChange"]> = (e) =>
    setPassword(e.target.value);
  const handleChange3: NonNullable<ComponentProps<"input">["onChange"]> = (e) => {
    setRecovery(e.target.checked);
    setPassword("");
  };
  return {
    close,
    handleSubmit: handleSubmit,
    handleChange: handleChange,
    recovery,
    password,
    handleChange2: handleChange2,
    handleChange3: handleChange3,
    busy,
  };
}
export default function RestoreDialog({ close }: { close: () => void }) {
  const { handleSubmit, handleChange, recovery, password, handleChange2, handleChange3, busy } =
    useRestoreDialogModel({ close });
  return (
    <Modal title="暗号化バックアップから復元" close={close}>
      <p>
        バックアップを検証し、まだ存在しないアイテムを追加します。現在の編集内容は保持されます。
      </p>
      <form onSubmit={handleSubmit}>
        <Field label="バックアップファイル">
          <input type="file" accept=".json,.veylo" required onChange={handleChange} />
        </Field>
        <Field label={recovery ? "復旧キー" : "マスターパスワード"}>
          <input
            type="password"
            autoComplete={recovery ? "off" : "current-password"}
            required
            value={password}
            onChange={handleChange2}
            disabled={busy}
          />
        </Field>
        <label className="checkbox">
          <input type="checkbox" checked={recovery} onChange={handleChange3} disabled={busy} />
          復旧キーを使う
        </label>
        <Button label="検証して復元" type="submit" variant="primary" isLoading={busy} />
      </form>
    </Modal>
  );
}

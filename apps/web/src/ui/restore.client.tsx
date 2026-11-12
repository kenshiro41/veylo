import { useState } from "react";
import { Button } from "@astryxdesign/core/Button";
import { restore } from "../application/vault.client";
import { Field, Modal } from "./components.client";
import { useAsyncAction } from "./use-async-action";

export default function RestoreDialog({ close }: { close: () => void }) {
  const { busy, perform } = useAsyncAction();
  const [password, setPassword] = useState("");
  const [recovery, setRecovery] = useState(false);
  const [file, setFile] = useState<File>();
  return (
    <Modal title="暗号化バックアップから復元" close={close}>
      <p>
        バックアップを検証し、まだ存在しないアイテムを追加します。現在の編集内容は保持されます。
      </p>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void perform(
            async () => {
              if (!file) throw new Error("ファイルを選択してください");
              if (file.size > 64 * 1024 * 1024) throw new Error("バックアップは64MBまでです");
              await restore(await file.text(), password, recovery);
            },
            "",
            close,
          );
        }}
      >
        <Field label="バックアップファイル">
          <input
            type="file"
            accept=".json,.veylo"
            required
            onChange={(e) => setFile(e.target.files?.[0])}
          />
        </Field>
        <Field label={recovery ? "復旧キー" : "マスターパスワード"}>
          <input
            type="password"
            required
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
        </Field>
        <label className="checkbox">
          <input
            type="checkbox"
            checked={recovery}
            onChange={(e) => setRecovery(e.target.checked)}
          />
          復旧キーを使う
        </label>
        <Button label="検証して復元" type="submit" variant="primary" isLoading={busy} />
      </form>
    </Modal>
  );
}

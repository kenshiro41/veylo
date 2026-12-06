import { type ComponentProps, useEffect, useRef, useState } from "react";
import {
  prepareNotionImport,
  type NotionImport,
} from "@/application/notion-import/notion-import.client";
import { importNotion, report } from "@/application/vault.client";
import { run } from "@/ui/hooks/use-async-action";
import { Button } from "@/ui/primitives/button.client";
import { Disclosure } from "@/ui/primitives/disclosure.client";
import { Field } from "@/ui/primitives/field.client";
import { Notice } from "@/ui/primitives/notice.client";
import surface from "@/ui/primitives/surface.module.css";
import styles from "@/ui/settings/settings.module.css";
function useNotionImportFormModel({ close }: { close: () => void }) {
  const active = useRef(false);
  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
    };
  }, []);
  const [preview, setPreview] = useState<NotionImport>();
  const [error, setError] = useState("");
  const [status, setStatus] = useState("");
  const busy = Boolean(status);
  const selectFile: NonNullable<ComponentProps<"input">["onChange"]> = (event) => {
    const file = event.target.files?.[0];
    run(async () => {
      setPreview(undefined);
      setError("");
      if (!file) return;
      setStatus("ファイルを読み込んでいます…");
      await prepareNotionImport(file)
        .then((data) => active.current && setPreview(data))
        .catch((failure: unknown) => {
          if (active.current) {
            setError(failure instanceof Error ? failure.message : "ファイルを読み込めません");
          }
        })
        .finally(() => {
          if (active.current) setStatus("");
        });
    });
  };
  const confirmImport = () =>
    run(async () => {
      if (!preview) return;
      setError("");
      setStatus("暗号化して保存しています…");
      await Promise.resolve()
        .then(() => importNotion(preview))
        .then(() => active.current && close())
        .catch((failure: unknown) => {
          if (active.current) {
            setError(failure instanceof Error ? failure.message : "インポートに失敗しました");
          } else {
            report(failure);
          }
        })
        .finally(() => {
          if (active.current) setStatus("");
        });
    });
  return {
    busy,
    selectFile,
    preview,
    error,
    status,
    confirmImport,
  };
}
export default function NotionImportForm({ close }: { close: () => void }) {
  const { busy, selectFile, preview, error, status, confirmImport } = useNotionImportFormModel({
    close,
  });
  return (
    <div className={styles.importRoot}>
      <ol>
        <li>Notionの「エクスポート」で「Markdown & CSV」を選択します。</li>
        <li>「サブページを含める」「サブページのフォルダーを作成」を有効にします。</li>
        <li>ダウンロードしたZIPを選択してください。解凍は不要です。</li>
      </ol>
      <p>
        ページ・階層・内部リンク・添付ファイルを取り込みます。CSVは通常の表として取り込まれます。Notionのビュー・数式・リレーションなどは再現されません。
      </p>
      <Field label="Notionエクスポートファイル">
        <input type="file" accept=".zip,.md,.markdown,.csv" disabled={busy} onChange={selectFile} />
      </Field>
      <p className={surface.muted}>
        上限は合計64MB、添付ファイル各5MB、Markdown・CSV各512KBです。解析と暗号化はすべて端末内で行います。
      </p>
      {preview && (
        <>
          <Notice>
            {preview.pages.length}ページ・{preview.attachments.length}
            件の添付を追加します。既存のページは変更しません。
          </Notice>
          <ul className={styles.importList}>
            {preview.pages.slice(0, 8).map((page) => (
              <li key={page.id}>{page.title}</li>
            ))}
            {preview.pages.length > 8 && <li>ほか{preview.pages.length - 8}ページ</li>}
          </ul>
          {preview.warnings.length > 0 && (
            <Disclosure summary={`取り込み時の注意（${preview.warnings.length}件）`}>
              <ul className={styles.importList}>
                {preview.warnings.map((warning) => (
                  <li key={warning}>{warning}</li>
                ))}
              </ul>
            </Disclosure>
          )}
        </>
      )}
      {error && <Notice variant="error">{error}</Notice>}
      {status && <output>{status}</output>}
      <div className={surface.actions}>
        <Button label="キャンセル" disabled={busy} onClick={close} />
        <Button
          label="インポート"
          variant="primary"
          disabled={!preview || busy}
          busy={busy}
          onClick={confirmImport}
        />
      </div>
    </div>
  );
}

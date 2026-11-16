import { useEffect, useRef, useState } from "react";
import { run } from "./use-async-action";
import { Button } from "@astryxdesign/core/Button";
import { prepareNotionImport, type NotionImport } from "../application/notion-import.client";
import { importNotion, report } from "../application/vault.client";

export default function NotionImportForm({ close }: { close: () => void }) {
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
  return (
    <div className="notion-import">
      <ol>
        <li>Notionの「エクスポート」で「Markdown & CSV」を選択します。</li>
        <li>「サブページを含める」「サブページのフォルダーを作成」を有効にします。</li>
        <li>ダウンロードしたZIPを選択してください。解凍は不要です。</li>
      </ol>
      <p>
        ページ・階層・内部リンク・添付を取り込みます。CSVは通常の表になります。Notionのビュー・数式・リレーションなどは再現しません。
      </p>
      <label className="field">
        <span>Notionエクスポートファイル</span>
        <input
          type="file"
          accept=".zip,.md,.markdown,.csv"
          disabled={busy}
          onChange={(event) => {
            const file = event.target.files?.[0];
            run(async () => {
              setPreview(undefined);
              setError("");
              if (!file) return;
              setStatus("ファイルを読み込んでいます…");
              try {
                const data = await prepareNotionImport(file);
                if (active.current) setPreview(data);
              } catch (error) {
                if (active.current)
                  setError(error instanceof Error ? error.message : "ファイルを読み込めません");
              } finally {
                if (active.current) setStatus("");
              }
            });
          }}
        />
      </label>
      <p className="muted">
        合計64MB、各添付5MB、Markdown・CSVは各512KBまで。解析と暗号化は端末内で行います。
      </p>
      {preview && (
        <>
          <p className="notice">
            {preview.pages.length}ページ・{preview.attachments.length}
            件の添付を追加します。既存のページは変更しません。
          </p>
          <ul className="import-preview">
            {preview.pages.slice(0, 8).map((page) => (
              <li key={page.id}>{page.title}</li>
            ))}
            {preview.pages.length > 8 && <li>ほか{preview.pages.length - 8}ページ</li>}
          </ul>
          {preview.warnings.length > 0 && (
            <details>
              <summary>取り込み時の注意（{preview.warnings.length}件）</summary>
              <ul className="import-warnings">
                {preview.warnings.map((warning) => (
                  <li key={warning}>{warning}</li>
                ))}
              </ul>
            </details>
          )}
        </>
      )}
      {error && (
        <p role="alert" className="notice">
          {error}
        </p>
      )}
      {status && <p role="status">{status}</p>}
      <div className="modal-actions">
        <Button label="キャンセル" isDisabled={busy} onClick={close} />
        <Button
          label="インポート"
          variant="primary"
          isDisabled={!preview || busy}
          isLoading={busy}
          onClick={() =>
            run(async () => {
              if (!preview) return;
              setError("");
              setStatus("暗号化して保存しています…");
              try {
                await importNotion(preview);
                if (active.current) close();
              } catch (error) {
                if (active.current)
                  setError(error instanceof Error ? error.message : "インポートに失敗しました");
                else report(error);
              } finally {
                if (active.current) setStatus("");
              }
            })
          }
        />
      </div>
    </div>
  );
}

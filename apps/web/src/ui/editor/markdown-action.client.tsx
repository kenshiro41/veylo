import { useEffect, useRef, useState } from "react";
import { downloadMarkdown } from "@/application/pages/markdown-download.client";
import { Button } from "@/ui/primitives/button.client";
import { Dialog } from "@/ui/primitives/dialog.client";
import { IconButton } from "@/ui/primitives/icon-button.client";
import styles from "./document.module.css";

function useMarkdownDownload(pageId: string, close: () => void) {
  const active = useRef<AbortController | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  useEffect(() => () => active.current?.abort(), []);
  const cancel = () => {
    active.current?.abort();
    close();
  };
  const start = async () => {
    if (active.current) return;
    const controller = new AbortController();
    active.current = controller;
    setBusy(true);
    setMessage("");
    try {
      const reduced = await downloadMarkdown(pageId, controller);
      if (reduced) setMessage("一部のリンクやブロックを省略してダウンロードを開始しました。");
      else close();
    } catch (error) {
      setMessage(
        controller.signal.aborted
          ? "ページまたは権限が変わったため中止しました。"
          : error instanceof RangeError
            ? "容量または件数の上限を超えています。"
            : !navigator.onLine
              ? "オフラインで本文または添付を取得できません。接続後に再試行してください。"
              : "書き出せませんでした。本文・添付の取得と閲覧権限を確認してください。",
      );
    } finally {
      active.current = null;
      setBusy(false);
    }
  };
  return { busy, message, cancel, start };
}
function MarkdownDialog({ pageId, close }: { pageId: string; close: () => void }) {
  const { busy, message, cancel, start } = useMarkdownDownload(pageId, close);
  return (
    <Dialog title="Markdownを書き出す" close={cancel}>
      <p>このページだけを暗号化されていない平文で保存します。添付がある場合は ZIP にまとめます。</p>
      <p>一部の書式やリンクは失われます。復元には暗号化バックアップを使ってください。</p>
      {message && <output>{message}</output>}
      <div className={styles.actions}>
        <Button label="キャンセル" onClick={cancel} />
        <Button
          label={busy ? "書き出し中…" : "書き出す"}
          variant="primary"
          disabled={busy}
          onClick={start}
        />
      </div>
    </Dialog>
  );
}

function useMarkdownDialog() {
  const [open, setOpen] = useState(false);
  const show = () => setOpen(true);
  const hide = () => setOpen(false);
  return { open, show, hide };
}
export function MarkdownAction({ pageId }: { pageId: string }) {
  const { open, show, hide } = useMarkdownDialog();
  return (
    <>
      <IconButton name="download" size="row" label="Markdownを書き出す" onClick={show} />
      {open && <MarkdownDialog pageId={pageId} close={hide} />}
    </>
  );
}

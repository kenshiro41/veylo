import { type ChangeEvent, useEffect, useRef, useState } from "react";
import { downloadMarkdown } from "@/application/pages/markdown-download.client";
import type { MarkdownRange } from "@/application/pages/markdown-paths";
import { type PanelFocus } from "@/ui/panel";
import { Button } from "@/ui/primitives/button.client";
import { Dialog } from "@/ui/primitives/dialog.client";
import { IconButton } from "@/ui/primitives/icon-button.client";
import styles from "./document.module.css";

function useMarkdownDownload(pageId: string, close: () => void) {
  const active = useRef<AbortController | null>(null);
  const [range, setRange] = useState<MarkdownRange>("page");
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
      const reduced = await downloadMarkdown(pageId, controller, range, (done, total) =>
        setMessage(done === total ? "ZIP を作成中…" : `${done} / ${total} ページを変換しました`),
      );
      if (reduced) setMessage("一部のリンクやブロックを省略してダウンロードを開始しました。");
      else close();
    } catch (error) {
      setMessage(
        controller.signal.aborted
          ? "ページまたは権限が変更されたため、書き出しを中止しました。必要に応じて再試行してください。"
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
  const changeRange = (event: ChangeEvent<HTMLSelectElement>) => {
    const value = event.currentTarget.value;
    if (value === "page" || value === "subtree" || value === "workspace") setRange(value);
    setMessage("");
  };
  return { range, changeRange, busy, message, cancel, start };
}
export function MarkdownDialog({
  pageId,
  close,
  finalFocus,
}: {
  pageId: string;
  close: () => void;
  finalFocus?: PanelFocus;
}) {
  const { range, changeRange, busy, message, cancel, start } = useMarkdownDownload(pageId, close);
  return (
    <Dialog title="Markdownを書き出す" close={cancel} finalFocus={finalFocus}>
      <label className={styles.sharing}>
        書き出す範囲
        <select disabled={busy} value={range} onChange={changeRange}>
          <option value="page">このページのみ</option>
          <option value="subtree">このページとすべての子ページ</option>
          <option value="workspace">ワークスペース全体</option>
        </select>
      </label>
      <p>
        暗号化されていない平文で保存します。
        {range === "page"
          ? "添付がある場合は ZIP にまとめます。"
          : "添付を含めて ZIP にまとめます。"}
      </p>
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

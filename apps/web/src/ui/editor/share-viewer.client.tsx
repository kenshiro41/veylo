import { BlockNoteEditor } from "@blocknote/core";
import { ja } from "@blocknote/core/locales";
import { createRoot } from "react-dom/client";
import * as v from "valibot";
import { editorSchema } from "@/application/pages/editor-schema.client";
import { shareBlocks, snapshotSchema } from "@/application/pages/share-snapshot.client";
import { EDITOR_TABLE_OPTIONS } from "@/application/pages/table-utils";
import { Button } from "@/ui/primitives/button.client";
import { Notice } from "@/ui/primitives/notice.client";
import { api } from "@veylo/api-client";
import { decode, decryptShare } from "@veylo/crypto";
import { isRecord, requireValue } from "@veylo/shared";
import { EditorView } from "./editor.client";
import styles from "./document.module.css";

function isBlock(value: unknown): value is typeof editorSchema.PartialBlock {
  return (
    isRecord(value) &&
    typeof value.type === "string" &&
    Object.hasOwn(editorSchema.blockSpecs, value.type) &&
    (value.children === undefined ||
      (Array.isArray(value.children) && value.children.every(isBlock)))
  );
}

export async function showShare(id: string, fragment: string) {
  const root = createRoot(document.body.appendChild(document.createElement("main")));
  const urls = new Map<string, string>();
  const clear = () => {
    for (const url of urls.values()) URL.revokeObjectURL(url);
    urls.clear();
  };
  const controller = new AbortController();
  window.addEventListener(
    "pagehide",
    () => {
      controller.abort();
      root.unmount();
      clear();
    },
    { once: true },
  );
  window.addEventListener("pageshow", (event) => {
    if (event.persisted) location.reload();
  });
  const load = async () => {
    root.render(<output className={styles.document}>共有ページを開いています…</output>);
    let reading = true;
    try {
      const envelope = await api.v1.shares.read(id);
      reading = false;
      const snapshot = v.parse(snapshotSchema, await decryptShare(id, fragment, envelope));
      controller.signal.throwIfAborted();
      root.render(renderSnapshot(snapshot, urls));
    } catch (error) {
      clear();
      if (controller.signal.aborted) return;
      // Only a transport failure can be retried. All link and decryption failures look alike.
      const retryable =
        reading &&
        (error instanceof TypeError ||
          (error instanceof DOMException && error.name === "TimeoutError"));
      root.render(<ShareError retry={retryable ? load : undefined} />);
    }
  };
  return load();
}

function ShareError({ retry }: { retry?: () => void }) {
  return (
    <div className={styles.document}>
      {retry ? (
        <>
          <Notice variant="error">通信エラーが発生しました。接続を確認してください。</Notice>
          <Button label="再試行" onClick={retry} />
        </>
      ) : (
        <Notice variant="error">
          共有ページを開けません。リンクが不正か、共有が終了しています。
        </Notice>
      )}
    </div>
  );
}

function renderSnapshot(snapshot: v.InferOutput<typeof snapshotSchema>, urls: Map<string, string>) {
  for (const [index, file] of snapshot.files.entries()) {
    const bytes = decode(file.data);
    urls.set(`file-${index}`, URL.createObjectURL(new Blob([bytes], { type: file.type })));
    bytes.fill(0);
  }
  const blocks = shareBlocks(snapshot.blocks, (ref) => requireValue(urls.get(ref)));
  if (!blocks.every(isBlock)) throw new Error("共有形式が不正です");
  const editor = BlockNoteEditor.create({
    schema: editorSchema,
    dictionary: ja,
    tables: EDITOR_TABLE_OPTIONS,
    initialContent: blocks.length ? blocks : undefined,
    domAttributes: { editor: { "aria-label": "ページ本文" } },
  });
  return (
    <article className={styles.document}>
      <span className={styles.statusText}>Veylo · 共有ページ（閲覧のみ）</span>
      <h1>{snapshot.title}</h1>
      <EditorView
        editor={editor}
        readOnly
        dark={document.documentElement.dataset.mode === "dark"}
      />
    </article>
  );
}

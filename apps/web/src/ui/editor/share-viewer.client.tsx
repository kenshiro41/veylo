import { BlockNoteEditor } from "@blocknote/core";
import { ja } from "@blocknote/core/locales";
import { createRoot } from "react-dom/client";
import * as v from "valibot";
import { editorSchema } from "@/application/pages/editor-schema.client";
import { shareBlocks, snapshotSchema } from "@/application/pages/share-snapshot.client";
import { EDITOR_TABLE_OPTIONS } from "@/application/pages/table-utils";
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
  root.render(<output className={styles.document}>共有メモを開いています…</output>);
  try {
    const envelope = await api.v1.shares.read(id);
    const snapshot = v.parse(snapshotSchema, await decryptShare(id, fragment, envelope));
    controller.signal.throwIfAborted();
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
    root.render(
      <article className={styles.document}>
        <span className={styles.statusText}>Veylo · 共有メモ（閲覧のみ）</span>
        <h1>{snapshot.title}</h1>
        <EditorView
          editor={editor}
          readOnly
          dark={document.documentElement.dataset.mode === "dark"}
        />
      </article>,
    );
  } catch {
    clear();
    if (!controller.signal.aborted) {
      root.render(
        <p role="alert" className={styles.document}>
          共有メモを開けません。リンクが不正か、共有が終了しています。
        </p>,
      );
    }
  }
}

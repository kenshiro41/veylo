import { BlockNoteEditor } from "@blocknote/core";
import { withCollaboration } from "@blocknote/core/yjs";
import { afterEach, beforeEach } from "vite-plus/test";
import { yUndoPluginKey } from "y-prosemirror";
import * as Y from "yjs";
import { editorSchema } from "@/application/pages/editor-schema.client";
import { extractTableTextGrid } from "@/application/pages/table-tsv";
import { EDITOR_TABLE_OPTIONS, normalizeTableContent } from "@/application/pages/table-utils";
import { setEditorTextSelection } from "@/ui/editor/editor-table-context.client";
import {
  handleEditorPaste,
  tableEnhancementsExtension,
} from "@/ui/editor/editor-table-extension.client";

export let container: HTMLDivElement;
let activeEditor: typeof editorSchema.BlockNoteEditor | undefined;
let activeDoc: Y.Doc | undefined;

export function registerTableHooks() {
  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
  });

  afterEach(() => {
    activeEditor?.unmount();
    activeEditor = undefined;
    activeDoc?.destroy();
    activeDoc = undefined;
    container.remove();
  });
}

export function mountEditor(blocks: Array<Record<string, unknown>>) {
  const doc = new Y.Doc();
  const editor = BlockNoteEditor.create(
    withCollaboration({
      schema: editorSchema,
      tables: EDITOR_TABLE_OPTIONS,
      extensions: [tableEnhancementsExtension],
      pasteHandler: handleEditorPaste,
      collaboration: {
        fragment: doc.getXmlFragment("body"),
        user: { name: "tester", color: "#2563eb" },
      },
    }),
  );
  editor.mount(container);
  editor.replaceBlocks(editor.document, blocks);
  activeEditor = editor;
  activeDoc = doc;
  return { editor, doc };
}

export function requireTableBlock(editor: typeof editorSchema.BlockNoteEditor, blockId: string) {
  const block = editor.getBlock(blockId);
  if (!block || block.type !== "table") throw new Error(`Missing table block: ${blockId}`);
  return block;
}

export function tableGrid(
  editor: typeof editorSchema.BlockNoteEditor,
  blockId: string,
): string[][] {
  return extractTableTextGrid(normalizeTableContent(requireTableBlock(editor, blockId).content));
}

export function stopUndoCapture(editor: typeof editorSchema.BlockNoteEditor) {
  yUndoPluginKey.getState(editor.prosemirrorState)?.undoManager.stopCapturing();
}

export function focusCellDom(editor: typeof editorSchema.BlockNoteEditor, cell: Element) {
  const paragraph = cell.querySelector("p") ?? cell;
  const pos = editor.prosemirrorView.posAtDOM(paragraph, 0);
  setEditorTextSelection(editor, pos);
  editor.focus();
}

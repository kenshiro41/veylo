import { BlockNoteEditor } from "@blocknote/core";
import { ja } from "@blocknote/core/locales";
import { withCollaboration } from "@blocknote/core/yjs";
import { BlockNoteViewRaw, ComponentsContext } from "@blocknote/react";
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import {
  afterEach,
  assert,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from "vite-plus/test";
import { yUndoPluginKey } from "y-prosemirror";
import * as Y from "yjs";
import { editorSchema } from "@/ui/editor/checklist-accessibility.client";
import {
  deleteEditorBlock,
  duplicateEditorBlock,
  getBlockActionCapabilities,
  getEditorHistoryState,
  isChecklistBlockActive,
  moveEditorBlock,
  nestEditorBlock,
  runEditorRedo,
  runEditorUndo,
  setBlockColor,
  setBlockTextAlignment,
  setCalloutVariant,
  setMediaPreviewWidth,
  toggleEditorChecklist,
  turnBlockInto,
  unnestEditorBlock,
} from "@/ui/editor/editor-block-actions.client";
import {
  closeEditorInsertMenu,
  getEditorInsertMenuState,
  openEditorInsertMenu,
  type VeyloEditor,
} from "@/ui/editor/editor-commands.client";
import { editorComponents } from "@/ui/editor/editor-components.client";
import { EditorInsertMenuController } from "@/ui/editor/editor-insert-menu.client";
import { EditorSlashMenuController } from "@/ui/editor/editor-slash-menu.client";
import { CompactFormattingToolbarController } from "@/ui/editor/editor-toolbar.client";
import styles from "@/ui/editor/editor.module.css";

let root: Root;
let container: HTMLDivElement;

function createCollaborativeEditor(doc: Y.Doc): VeyloEditor {
  return BlockNoteEditor.create(
    withCollaboration({
      collaboration: {
        fragment: doc.getXmlFragment("body"),
        user: { name: "テスト", color: "#2563eb" },
      },
      schema: editorSchema,
      dictionary: ja,
    }),
  );
}

function mountEditor(editor: VeyloEditor) {
  flushSync(() => {
    root.render(
      createElement(
        ComponentsContext.Provider,
        { value: editorComponents },
        createElement(
          BlockNoteViewRaw<
            typeof editorSchema.blockSchema,
            typeof editorSchema.inlineContentSchema,
            typeof editorSchema.styleSchema
          >,
          {
            className: `veylo-editor ${styles.root}`,
            editor,
            theme: "light",
            sideMenu: false,
            formattingToolbar: false,
            slashMenu: false,
            linkToolbar: false,
            filePanel: false,
            tableHandles: false,
            emojiPicker: false,
          },
          createElement(EditorSlashMenuController),
          createElement(EditorInsertMenuController),
        ),
      ),
    );
  });
}

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  flushSync(() => root.unmount());
  container.remove();
});

describe("editor block actions", () => {
  it("tracks undo/redo state and reverts edits cleanly in one step", async () => {
    const doc = new Y.Doc();
    const editor = createCollaborativeEditor(doc);
    mountEditor(editor);
    await Promise.resolve();
    const first = editor.document[0];
    editor.updateBlock(first, { content: "初期" });
    const undoManager = yUndoPluginKey.getState(editor.prosemirrorState)?.undoManager;
    undoManager?.clear();

    expect(getEditorHistoryState(editor)).toStrictEqual({ canUndo: false, canRedo: false });

    editor.updateBlock(first, { content: "変更後" });
    expect(getEditorHistoryState(editor)).toStrictEqual({ canUndo: true, canRedo: false });
    expect(editor.document[0]?.content).toStrictEqual([
      { type: "text", text: "変更後", styles: {} },
    ]);

    expect(runEditorUndo(editor)).toBe(true);
    expect(editor.document[0]?.content).toStrictEqual([{ type: "text", text: "初期", styles: {} }]);
    expect(getEditorHistoryState(editor)).toStrictEqual({ canUndo: false, canRedo: true });

    expect(runEditorRedo(editor)).toBe(true);
    expect(editor.document[0]?.content).toStrictEqual([
      { type: "text", text: "変更後", styles: {} },
    ]);
    doc.destroy();
  });

  it("toggles text blocks to checklist and inserts checklist after non-text blocks", () => {
    const doc = new Y.Doc();
    const editor = createCollaborativeEditor(doc);
    mountEditor(editor);
    const first = editor.document[0];
    editor.updateBlock(first, { content: "タスク" });
    expect(isChecklistBlockActive(editor)).toBe(false);

    toggleEditorChecklist(editor);
    expect(isChecklistBlockActive(editor)).toBe(true);
    expect(editor.document[0]?.type).toBe("checkListItem");

    toggleEditorChecklist(editor);
    expect(isChecklistBlockActive(editor)).toBe(false);
    expect(editor.document[0]?.type).toBe("paragraph");

    const [divider] = editor.insertBlocks([{ type: "divider" }], first, "after");
    editor.setTextCursorPosition(divider);
    toggleEditorChecklist(editor);
    expect(editor.document).toHaveLength(3);
    expect(editor.document[1]?.type).toBe("divider");
    expect(editor.document[2]?.type).toBe("checkListItem");
    doc.destroy();
  });

  it("repairs repeated IDs in one insertion without renaming unique or nested blocks", async () => {
    const doc = new Y.Doc();
    onTestFinished(() => doc.destroy());
    const editor = createCollaborativeEditor(doc);
    mountEditor(editor);
    const first = editor.document[0];
    editor.insertBlocks(
      [
        { id: "repeat", type: "paragraph", content: "A" },
        {
          id: "parent",
          type: "bulletListItem",
          children: [{ id: "child", type: "paragraph", content: "nested" }],
        },
        { id: "repeat", type: "paragraph", content: "B" },
        { id: "tail", type: "checkListItem", content: "C" },
      ],
      first,
      "after",
    );
    const blocks = editor.document;
    expect(new Set(blocks.map((block) => block.id)).size).toBe(5);
    expect(blocks[0].id).toBe(first.id);
    expect(blocks[2]).toMatchObject({ id: "parent", children: [{ id: "child" }] });
    expect(blocks[4].id).toBe("tail");
    await expect
      .element(container.querySelector<HTMLInputElement>('[data-id="tail"] input'))
      .toHaveAccessibleName("C");
  });

  it("duplicates styled blocks with descendants using fresh IDs and undoes in one step", () => {
    const doc = new Y.Doc();
    const editor = createCollaborativeEditor(doc);
    mountEditor(editor);
    const first = editor.document[0];
    editor.updateBlock(first, {
      content: [{ type: "text", text: "親", styles: { bold: true } }],
      children: [{ type: "paragraph", content: "子" }],
    });
    const undoManager = yUndoPluginKey.getState(editor.prosemirrorState)?.undoManager;
    undoManager?.stopCapturing();

    duplicateEditorBlock(editor, first.id);
    expect(editor.document).toHaveLength(2);
    const copy = editor.document[1];
    expect(copy.id).not.toBe(first.id);
    expect(copy.content).toStrictEqual([{ type: "text", text: "親", styles: { bold: true } }]);
    expect(copy.children).toHaveLength(1);
    expect(copy.children[0].id).not.toBe(editor.document[0].children[0].id);
    expect(copy.children[0].content).toStrictEqual([{ type: "text", text: "子", styles: {} }]);

    undoManager?.undo();
    expect(editor.document).toHaveLength(1);
    doc.destroy();
  });

  it("duplicates list, quote, heading, code, table, and divider blocks with fresh IDs", () => {
    const doc = new Y.Doc();
    const editor = createCollaborativeEditor(doc);
    mountEditor(editor);
    const seed = editor.document[0];
    const blocks = editor.insertBlocks(
      [
        { type: "bulletListItem", content: "箇条書き" },
        { type: "numberedListItem", content: "番号付き" },
        { type: "checkListItem", content: "タスク" },
        { type: "toggleListItem", content: "トグル" },
        { type: "quote", content: "引用" },
        { type: "heading", props: { level: 3 }, content: "見出し" },
        { type: "codeBlock", props: { language: "text" }, content: "const x = 1;" },
        {
          type: "table",
          content: {
            type: "tableContent",
            rows: [{ cells: ["A", "B"] }],
          },
        },
        { type: "divider" },
      ],
      seed,
      "after",
    );
    for (const block of blocks) {
      const beforeCount = editor.document.length;
      duplicateEditorBlock(editor, block.id);
      expect(editor.document).toHaveLength(beforeCount + 1);
    }
    doc.destroy();
  });

  it("supports move, nest/unnest, turn-into, alignment, color, and delete capabilities", () => {
    const doc = new Y.Doc();
    const editor = createCollaborativeEditor(doc);
    mountEditor(editor);
    const first = editor.document[0];
    editor.updateBlock(first, { content: "1番目" });
    const [second] = editor.insertBlocks([{ type: "paragraph", content: "2番目" }], first, "after");

    const firstCaps = getBlockActionCapabilities(editor, first.id);
    expect(firstCaps.canMoveUp).toBe(false);
    expect(firstCaps.canMoveDown).toBe(true);
    expect(firstCaps.canTurnInto).toBe(true);
    expect(firstCaps.canChangeColor).toBe(true);
    expect(firstCaps.canNest).toBe(false);
    expect(firstCaps.canUnnest).toBe(false);

    // Querying and nesting/unnesting a non-cursor block uses targetBlockId semantics.
    editor.setTextCursorPosition(first);
    const nonCursorSecondCaps = getBlockActionCapabilities(editor, second.id);
    expect(nonCursorSecondCaps.canNest).toBe(true);
    expect(nonCursorSecondCaps.canUnnest).toBe(false);
    nestEditorBlock(editor, second.id);
    expect(editor.document).toHaveLength(1);
    expect(editor.document[0]?.children[0]?.id).toBe(second.id);
    editor.setTextCursorPosition(first);
    const nestedNonCursorCaps = getBlockActionCapabilities(editor, second.id);
    expect(nestedNonCursorCaps.canNest).toBe(false);
    expect(nestedNonCursorCaps.canUnnest).toBe(true);
    unnestEditorBlock(editor, second.id);
    expect(editor.document).toHaveLength(2);

    editor.setTextCursorPosition(second);
    const secondCaps = getBlockActionCapabilities(editor, second.id);
    expect(secondCaps.canMoveUp).toBe(true);
    expect(secondCaps.canMoveDown).toBe(false);
    expect(secondCaps.canNest).toBe(true);
    expect(secondCaps.canUnnest).toBe(false);

    nestEditorBlock(editor);
    expect(editor.document).toHaveLength(1);
    expect(editor.document[0]?.children[0]?.id).toBe(second.id);

    unnestEditorBlock(editor);
    expect(editor.document).toHaveLength(2);

    moveEditorBlock(editor, "up", second.id);
    expect(editor.document.map((b) => b.id)).toStrictEqual([second.id, first.id]);
    expect(editor.getTextCursorPosition().block.id).toBe(second.id);

    moveEditorBlock(editor, "down", second.id);
    expect(editor.document.map((b) => b.id)).toStrictEqual([first.id, second.id]);
    expect(editor.getTextCursorPosition().block.id).toBe(second.id);

    moveEditorBlock(editor, "up", second.id);
    expect(editor.document.map((b) => b.id)).toStrictEqual([second.id, first.id]);
    expect(editor.getTextCursorPosition().block.id).toBe(second.id);

    turnBlockInto(editor, second.id, { type: "heading", props: { level: 2 } });
    expect(editor.document[0]?.type).toBe("heading");
    expect(editor.document[0]?.props).toMatchObject({ level: 2 });

    setBlockTextAlignment(editor, "center", second.id);
    expect(editor.document[0]?.props).toMatchObject({ textAlignment: "center" });

    setBlockColor(editor, second.id, "background", "blue");
    expect(editor.document[0]?.props).toMatchObject({ backgroundColor: "blue" });

    deleteEditorBlock(editor, second.id);
    expect(editor.document).toHaveLength(1);
    expect(editor.document[0]?.id).toBe(first.id);

    const [divider] = editor.insertBlocks([{ type: "divider" }], first, "after");
    editor.setTextCursorPosition(divider);
    moveEditorBlock(editor, "up", divider.id);
    expect(editor.document.map((b) => b.id)).toStrictEqual([divider.id, first.id]);
    expect(editor.getTextCursorPosition().block.id).toBe(divider.id);
    moveEditorBlock(editor, "down", divider.id);
    expect(editor.document.map((b) => b.id)).toStrictEqual([first.id, divider.id]);
    expect(editor.getTextCursorPosition().block.id).toBe(divider.id);

    // Deleting a block adjacent to a non-inline divider moves cursor safely without "end".
    const [afterDivider] = editor.insertBlocks(
      [{ type: "paragraph", content: "削除対象" }],
      divider,
      "after",
    );
    editor.setTextCursorPosition(afterDivider, "end");
    deleteEditorBlock(editor, afterDivider.id);
    expect(editor.document.map((b) => b.id)).toStrictEqual([first.id, divider.id]);
    expect(editor.getTextCursorPosition().block.id).toBe(divider.id);

    // Unknown targetBlockId is safely ignored.
    nestEditorBlock(editor, "missing-block");
    unnestEditorBlock(editor, "missing-block");
    doc.destroy();
  });

  it("keeps Y.Doc and undo stack untouched when insert menu opens and cancels", () => {
    const doc = new Y.Doc();
    const editor = createCollaborativeEditor(doc);
    mountEditor(editor);
    const first = editor.document[0];
    editor.updateBlock(first, { content: "維持する段落" });
    const undoManager = yUndoPluginKey.getState(editor.prosemirrorState)?.undoManager;
    undoManager?.stopCapturing();
    const initialUndoLen = undoStackLength(undoManager);
    const updateSpy = vi.fn();
    doc.on("update", updateSpy);

    flushSync(() => openEditorInsertMenu(editor, first.id));
    expect(getEditorInsertMenuState(editor).kind).toBe("commands");
    flushSync(() => closeEditorInsertMenu(editor));
    expect(getEditorInsertMenuState(editor).kind).toBe("closed");
    expect(updateSpy).not.toHaveBeenCalled();
    expect(undoStackLength(undoManager)).toBe(initialUndoLen);

    doc.off("update", updateSpy);
    doc.destroy();
  });

  it("hides compact toolbar, dock, and block menu when the editor is read-only", () => {
    const doc = new Y.Doc();
    const editor = createCollaborativeEditor(doc);
    flushSync(() => {
      root.render(
        createElement(
          ComponentsContext.Provider,
          { value: editorComponents },
          createElement(
            BlockNoteViewRaw<
              typeof editorSchema.blockSchema,
              typeof editorSchema.inlineContentSchema,
              typeof editorSchema.styleSchema
            >,
            {
              className: `veylo-editor ${styles.root}`,
              editor,
              editable: false,
              theme: "light",
              sideMenu: false,
              formattingToolbar: false,
              slashMenu: false,
              linkToolbar: false,
              filePanel: false,
              tableHandles: false,
              emojiPicker: false,
            },
            createElement(CompactFormattingToolbarController),
          ),
        ),
      );
    });
    expect(container.querySelector(".bn-mobile-formatting-toolbar")).toBeNull();
    expect(container.querySelector('[data-testid="compact-editor-dock"]')).toBeNull();
    expect(container.querySelector('[aria-label="ブロック操作・その他の装飾"]')).toBeNull();
    doc.destroy();
  });

  it("applies non-drag media width presets in one undo step for image blocks", async () => {
    const doc = new Y.Doc();
    const editor = createCollaborativeEditor(doc);
    mountEditor(editor);
    await Promise.resolve();
    const first = editor.document[0];
    const [image] = editor.insertBlocks(
      [
        {
          type: "image",
          props: {
            url: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNQTX4NAAIkAXSaGkHUAAAAAElFTkSuQmCC",
            previewWidth: 400,
          },
        },
      ],
      first,
      "after",
    );
    const undoManager = yUndoPluginKey.getState(editor.prosemirrorState)?.undoManager;
    undoManager?.stopCapturing();

    const containerWidth = effectiveContainerWidth(editor);
    const halfWidth = Math.max(64, Math.round(containerWidth * 0.5));
    const fullWidth = Math.max(64, Math.round(containerWidth));
    setMediaPreviewWidth(editor, image.id, 0.5);
    expect(editor.getBlock(image.id)?.props).toMatchObject({ previewWidth: halfWidth });
    undoManager?.stopCapturing();

    setMediaPreviewWidth(editor, image.id, 1);
    expect(editor.getBlock(image.id)?.props).toMatchObject({ previewWidth: fullWidth });

    // When clientWidth === 0 (e.g., before layout or hidden), fall back to 640 instead of 64.
    const hostChild = editor.domElement?.firstElementChild;
    assert(hostChild, "Expected editor host child element");
    const zeroWidthSpy = vi.spyOn(hostChild, "clientWidth", "get").mockReturnValue(0);
    onTestFinished(() => zeroWidthSpy.mockRestore());
    setMediaPreviewWidth(editor, image.id, 0.5);
    expect(editor.getBlock(image.id)?.props).toMatchObject({ previewWidth: 320 });
    setMediaPreviewWidth(editor, image.id, 1);
    expect(editor.getBlock(image.id)?.props).toMatchObject({ previewWidth: 640 });
    zeroWidthSpy.mockRestore();
    setMediaPreviewWidth(editor, image.id, 1);
    expect(editor.getBlock(image.id)?.props).toMatchObject({ previewWidth: fullWidth });

    undoManager?.undo();
    expect(editor.getBlock(image.id)?.props).toMatchObject({ previewWidth: halfWidth });
    undoManager?.undo();
    expect(editor.getBlock(image.id)?.props).toMatchObject({ previewWidth: 400 });
    doc.destroy();
  });

  it("covers turnBlockInto variants, color/alignment/callout guards, video width, and delete fallbacks", () => {
    const doc = new Y.Doc();
    const editor = createCollaborativeEditor(doc);
    mountEditor(editor);
    const first = editor.document[0];
    editor.updateBlock(first, { content: "対象" });

    // Exercise every supported turnBlockInto target type plus missing/unsupported guards
    turnBlockInto(editor, "missing-id", { type: "paragraph" });
    turnBlockInto(editor, first.id, { type: "bulletListItem" });
    expect(editor.getBlock(first.id)?.type).toBe("bulletListItem");
    turnBlockInto(editor, first.id, { type: "numberedListItem" });
    expect(editor.getBlock(first.id)?.type).toBe("numberedListItem");
    turnBlockInto(editor, first.id, { type: "checkListItem" });
    expect(editor.getBlock(first.id)?.type).toBe("checkListItem");
    turnBlockInto(editor, first.id, { type: "toggleListItem" });
    expect(editor.getBlock(first.id)?.type).toBe("toggleListItem");
    turnBlockInto(editor, first.id, { type: "quote" });
    expect(editor.getBlock(first.id)?.type).toBe("quote");
    turnBlockInto(editor, first.id, { type: "callout", props: { variant: "tip" } });
    expect(editor.getBlock(first.id)?.type).toBe("callout");
    turnBlockInto(editor, first.id, { type: "paragraph" });
    expect(editor.getBlock(first.id)?.type).toBe("paragraph");
    turnBlockInto(editor, first.id, { type: "divider" });
    expect(editor.getBlock(first.id)?.type).toBe("paragraph");

    setCalloutVariant(editor, first.id, "warning");
    expect(editor.getBlock(first.id)?.type).toBe("paragraph");

    editor.setTextCursorPosition(first.id);
    setBlockTextAlignment(editor, "right");
    expect(editor.getBlock(first.id)?.props).toMatchObject({ textAlignment: "right" });
    setBlockColor(editor, first.id, "text", "red");
    expect(editor.getBlock(first.id)?.props).toMatchObject({ textColor: "red" });
    setBlockColor(editor, "missing-id", "text", "red");

    // Nest/unnest guards when not permitted
    nestEditorBlock(editor);
    unnestEditorBlock(editor);

    // Non-alignable/non-media divider and video width preset
    const [divider, video] = editor.insertBlocks(
      [
        { type: "divider" },
        { type: "video", props: { url: "https://example.com/v.mp4", previewWidth: 320 } },
      ],
      first,
      "after",
    );
    setBlockTextAlignment(editor, "center", divider.id);
    setMediaPreviewWidth(editor, divider.id, 0.5);
    setMediaPreviewWidth(editor, video.id, 0.75);
    const containerWidth = rawContainerWidth(editor);
    expect(editor.getBlock(video.id)?.props).toMatchObject({
      previewWidth: Math.max(64, Math.round(containerWidth * 0.75)),
    });

    // deleteEditorBlock with implicit target and next-block fallback
    editor.setTextCursorPosition(first.id);
    deleteEditorBlock(editor);
    expect(editor.getBlock(first.id)).toBeUndefined();
    deleteEditorBlock(editor, "missing-id");
    doc.destroy();
  });
});

function undoStackLength(undoManager: { undoStack: unknown[] } | undefined) {
  return undoManager?.undoStack.length ?? 0;
}

function effectiveContainerWidth(editor: { domElement?: HTMLElement | null }) {
  const measuredWidth = editor.domElement?.firstElementChild?.clientWidth ?? 0;
  return measuredWidth > 0 ? measuredWidth : 640;
}

function rawContainerWidth(editor: { domElement?: HTMLElement | null }) {
  return editor.domElement?.firstElementChild?.clientWidth ?? 640;
}

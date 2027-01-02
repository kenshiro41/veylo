import { BlockNoteEditor } from "@blocknote/core";
import { withCollaboration } from "@blocknote/core/yjs";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import * as Y from "yjs";
import { editorSchema } from "@/ui/editor/checklist-accessibility.client";
import type { EditorOutlineTarget } from "@/ui/editor/document-outline-dom.client";
import type { VeyloEditor } from "@/ui/editor/editor-commands.client";
import {
  type EditorBodyHandle,
  useEditorBodyHandle,
  useEditorEmptyBody,
  useEditorOutlineTarget,
  useEditorReplaceTarget,
  useEditorSearchTarget,
} from "@/ui/editor/editor-desktop-hooks.client";
import type { EditorReplaceTarget, EditorSearchTarget } from "@/ui/editor/page-find-dom.client";

function createTestEditor(target: Y.Doc): VeyloEditor {
  return BlockNoteEditor.create(
    withCollaboration({
      collaboration: {
        fragment: target.getXmlFragment("body"),
        user: { name: "この端末", color: "#2563eb" },
      },
      schema: editorSchema,
    }),
  );
}

type HarnessProps = {
  editor: VeyloEditor;
  doc: Y.Doc;
  readOnly: boolean;
  onSearch?: (target: EditorSearchTarget | null) => void;
  onReplace?: (target: EditorReplaceTarget | null) => void;
  onBody?: (handle: EditorBodyHandle | null) => void;
  onSelection?: (range: { anchor: number; head: number }) => void;
  onOutline?: (target: EditorOutlineTarget | null) => void;
  onEmpty?: (empty: boolean) => void;
};

function HooksHarness({
  editor,
  doc,
  readOnly,
  onSearch,
  onReplace,
  onBody,
  onSelection,
  onOutline,
  onEmpty,
}: HarnessProps) {
  useEditorSearchTarget(editor, doc, onSearch);
  useEditorReplaceTarget(editor, readOnly, onReplace);
  useEditorBodyHandle(editor, onBody, onSelection);
  useEditorOutlineTarget(editor, doc, onOutline);
  useEditorEmptyBody(editor, doc, readOnly, onEmpty);
  return null;
}

const targets: {
  search: EditorSearchTarget | null;
  replace: EditorReplaceTarget | null;
  body: EditorBodyHandle | null;
  outline: EditorOutlineTarget | null;
} = { search: null, replace: null, body: null, outline: null };
const selections: Array<{ anchor: number; head: number }> = [];
const emptyStates: boolean[] = [];

const handleSearch = (target: EditorSearchTarget | null) => {
  targets.search = target;
};
const handleReplace = (target: EditorReplaceTarget | null) => {
  targets.replace = target;
};
const handleBody = (handle: EditorBodyHandle | null) => {
  targets.body = handle;
};
const handleSelection = (range: { anchor: number; head: number }) => {
  selections.push(range);
};
const handleOutline = (target: EditorOutlineTarget | null) => {
  targets.outline = target;
};
const handleEmpty = (empty: boolean) => {
  emptyStates.push(empty);
};

let container: HTMLDivElement;
let editorContainer: HTMLDivElement;
let root: Root | undefined;
let doc: Y.Doc;
let activeEditor: VeyloEditor | undefined;

beforeEach(() => {
  targets.search = null;
  targets.replace = null;
  targets.body = null;
  targets.outline = null;
  selections.length = 0;
  emptyStates.length = 0;
  container = document.createElement("div");
  editorContainer = document.createElement("div");
  document.body.append(container, editorContainer);
  doc = new Y.Doc();
});

afterEach(() => {
  flushSync(() => root?.unmount());
  root = undefined;
  activeEditor?.unmount();
  activeEditor = undefined;
  container.remove();
  editorContainer.remove();
  doc.destroy();
});

function requireValue<T>(value: T | null | undefined, label: string): T {
  if (value === null || value === undefined) throw new Error(`Missing ${label}`);
  return value;
}

it("wires search, replace, body handle, outline, and empty-body hooks end-to-end", async () => {
  const editor = createTestEditor(doc);
  activeEditor = editor;
  editor.mount(editorContainer);

  root = createRoot(container);
  flushSync(() => {
    root?.render(
      <HooksHarness
        editor={editor}
        doc={doc}
        readOnly={false}
        onSearch={handleSearch}
        onReplace={handleReplace}
        onBody={handleBody}
        onSelection={handleSelection}
        onOutline={handleOutline}
        onEmpty={handleEmpty}
      />,
    );
  });

  // Initial empty body is true
  expect(emptyStates.at(-1)).toBe(true);

  const search = requireValue(targets.search, "searchTarget");
  const replace = requireValue(targets.replace, "replaceTarget");
  const body = requireValue(targets.body, "bodyHandle");
  const outline = requireValue(targets.outline, "outlineTarget");

  // Search target subscribe + getDoc + domAtPos
  const searchListener = vi.fn();
  const unsubSearch = search.subscribe(searchListener);
  expect(search.getDoc()).toBeDefined();
  expect(search.domAtPos(1)).toBeDefined();

  // Composition events pause empty-body flag
  const pmDom = editor.prosemirrorView.dom;
  pmDom.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
  expect(emptyStates.at(-1)).toBe(false);
  pmDom.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
  await new Promise((resolve) => queueMicrotask(() => resolve(undefined)));
  expect(emptyStates.at(-1)).toBe(true);

  // replaceEmptyBody populates empty document with template blocks
  const replaced = body.replaceEmptyBody([
    { type: "heading", props: { level: 2 }, content: "Intro" },
    { type: "paragraph", content: "foo bar foo" },
  ]);
  expect(replaced).toBe(true);
  // Second call on non-empty body returns false
  expect(body.replaceEmptyBody([{ type: "paragraph", content: "ignored" }])).toBe(false);

  await new Promise((resolve) => queueMicrotask(() => resolve(undefined)));
  expect(searchListener).toHaveBeenCalled();
  expect(emptyStates.at(-1)).toBe(false);

  // Outline target reads heading & element
  const headings = outline.getHeadings();
  expect(headings).toHaveLength(1);
  expect(headings[0].text).toBe("Intro");
  // Cached headings return same reference when unchanged
  expect(outline.getHeadings()).toBe(headings);
  expect(outline.getHeadingElement(headings[0].id)).not.toBeNull();
  expect(outline.getHeadingElement("non-existent-id")).toBeNull();

  // Body handle focusStart, selection range, restoreSelectionRange, isFocused
  body.focusStart();
  expect(body.isFocused()).toBe(true);
  const range = body.getSelectionRange();
  expect(range).not.toBeNull();
  body.restoreSelectionRange(2, 2);
  expect(selections.length).toBeGreaterThan(0);

  // Replace target replaceRange and replaceAllRanges + bounds guards
  expect(replace.replaceRange(-1, 2, "x")).toBe(false);
  expect(replace.replaceRange(1, 2, "X")).toBe(true);
  expect(replace.replaceAllRanges([], "Z")).toBe(0);
  expect(replace.replaceAllRanges([{ from: -5, to: 1 }], "Z")).toBe(0);
  expect(replace.replaceAllRanges([{ from: 1, to: 2 }], "I")).toBe(1);

  unsubSearch();

  // Switching to readOnly nulls out replace target and resets empty body to false
  flushSync(() => {
    root?.render(
      <HooksHarness
        editor={editor}
        doc={doc}
        readOnly={true}
        onSearch={handleSearch}
        onReplace={handleReplace}
        onBody={handleBody}
        onSelection={handleSelection}
        onOutline={handleOutline}
        onEmpty={handleEmpty}
      />,
    );
  });
  expect(targets.replace).toBeNull();
  expect(emptyStates.at(-1)).toBe(false);
});

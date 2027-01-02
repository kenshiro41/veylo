import { BlockNoteEditor } from "@blocknote/core";
import { ja } from "@blocknote/core/locales";
import { withCollaboration } from "@blocknote/core/yjs";
import { BlockNoteViewRaw, ComponentsContext, UIModeContext } from "@blocknote/react";
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, assert, beforeEach, expect, it, vi } from "vite-plus/test";
import { cdp, page } from "vite-plus/test/browser";
import { Awareness, applyAwarenessUpdate, encodeAwarenessUpdate } from "y-protocols/awareness";
import * as Y from "yjs";
import { EDITOR_TABLE_OPTIONS } from "@/application/pages/table-utils";
import { editorSchema } from "@/ui/editor/checklist-accessibility.client";
import { createRemoteCursorAwareness } from "@/ui/editor/editor-collaboration-cursor.client";
import type { VeyloEditor } from "@/ui/editor/editor-commands.client";
import { editorComponents } from "@/ui/editor/editor-components.client";
import { getTableCursorContext } from "@/ui/editor/editor-table-context.client";
import { tableEnhancementsExtension } from "@/ui/editor/editor-table-extension.client";
import { CompactFormattingToolbarController } from "@/ui/editor/editor-toolbar.client";

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  flushSync(() => root.unmount());
  container.remove();
});

it("forwards remote awareness changes and ignores local-only changes for yCursorPlugin", () => {
  const localDoc = new Y.Doc();
  const remoteDoc = new Y.Doc();
  const localAwareness = new Awareness(localDoc);
  const remoteAwareness = new Awareness(remoteDoc);
  const filtered = createRemoteCursorAwareness(localAwareness);

  const onChange = vi.fn();
  filtered.on("change", onChange);

  localAwareness.setLocalStateField("user", { name: "自分", color: "#1d4ed8" });
  expect(onChange).not.toHaveBeenCalled();

  remoteAwareness.setLocalStateField("user", { name: "相手", color: "#b91c1c" });
  const update = encodeAwarenessUpdate(remoteAwareness, [remoteDoc.clientID]);
  applyAwarenessUpdate(localAwareness, update, "remote");
  expect(onChange).toHaveBeenCalledTimes(1);

  filtered.off("change", onChange);
  remoteAwareness.setLocalStateField("cursor", { anchor: null, head: null });
  const nextUpdate = encodeAwarenessUpdate(remoteAwareness, [remoteDoc.clientID]);
  applyAwarenessUpdate(localAwareness, nextUpdate, "remote");
  expect(onChange).toHaveBeenCalledTimes(1);

  remoteAwareness.destroy();
  localAwareness.destroy();
  remoteDoc.destroy();
  localDoc.destroy();
});

it("preserves table cell selection on mobile touch tap when unfocused with awareness enabled", async () => {
  await page.viewport(390, 844);
  const session = cdp();
  await session.send("Emulation.setDeviceMetricsOverride", {
    width: 390,
    height: 844,
    deviceScaleFactor: 2,
    mobile: true,
  });
  await session.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });

  const doc = new Y.Doc();
  const rawAwareness = new Awareness(doc);
  const awareness = createRemoteCursorAwareness(rawAwareness);
  const editor: VeyloEditor = BlockNoteEditor.create(
    withCollaboration({
      collaboration: {
        fragment: doc.getXmlFragment("body"),
        provider: { awareness },
        showCursorLabels: "always",
        user: { name: "メンバー", color: "#1d4ed8" },
      },
      schema: editorSchema,
      tables: EDITOR_TABLE_OPTIONS,
      dictionary: ja,
      extensions: [tableEnhancementsExtension],
    }),
  );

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
            editor,
            formattingToolbar: false,
            linkToolbar: false,
            sideMenu: false,
            slashMenu: false,
            filePanel: false,
            tableHandles: false,
            emojiPicker: false,
            theme: "light",
          },
          createElement(
            UIModeContext.Provider,
            { value: "mobile" },
            createElement(CompactFormattingToolbarController, {}),
          ),
        ),
      ),
    );
  });

  editor.replaceBlocks(editor.document, [
    { type: "heading", content: "大きな見出し" },
    ...Array.from({ length: 24 }, (_, i) => ({
      type: "paragraph" as const,
      content: `ダミー段落 ${i + 1}`,
    })),
    {
      type: "table",
      content: {
        type: "tableContent",
        columnWidths: [120, 120],
        rows: [{ cells: ["項目", "ステータス"] }, { cells: ["タスク1", "進行中"] }],
      },
    },
  ]);
  await new Promise((r) => setTimeout(r, 50));

  const firstBlock = editor.document[0];
  assert(firstBlock);
  editor.setTextCursorPosition(firstBlock, "start");
  const outsideButton = document.createElement("button");
  outsideButton.textContent = "outside";
  document.body.prepend(outsideButton);
  outsideButton.focus();
  window.scrollTo(0, 0);
  await new Promise((r) => setTimeout(r, 50));

  const td = container.querySelector("table td");
  assert(td);
  td.scrollIntoView({ block: "center" });
  const rect = td.getBoundingClientRect();
  const x = rect.left + rect.width / 2;
  const y = rect.top + rect.height / 2;

  await session.send("Input.dispatchTouchEvent", {
    type: "touchStart",
    touchPoints: [{ x, y, radiusX: 1, radiusY: 1, force: 1, id: 1 }],
  });
  await session.send("Input.dispatchTouchEvent", {
    type: "touchEnd",
    touchPoints: [],
  });
  await new Promise((r) => setTimeout(r, 200));

  expect(getTableCursorContext(editor)).not.toBeNull();
  expect(rawAwareness.getLocalState()?.cursor).toBeTruthy();

  outsideButton.remove();
  rawAwareness.destroy();
  doc.destroy();
});

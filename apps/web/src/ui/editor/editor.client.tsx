import { useMediaQuery } from "@astryxdesign/core/hooks";
import { components } from "@blocknote/ariakit";
import { createExtension } from "@blocknote/core";
import { SuggestionMenu } from "@blocknote/core/extensions";
import { ja } from "@blocknote/core/locales";
import { withCollaboration } from "@blocknote/core/yjs";
import {
  BlockNoteViewRaw,
  type Components,
  ComponentsContext,
  DesktopFormattingToolbarController,
  FormattingToolbar,
  getFormattingToolbarItems,
  MobileFormattingToolbarController,
  SideMenuController,
  useBlockNoteEditor,
  useCreateBlockNote,
  useExtension,
  useVirtualKeyboard,
} from "@blocknote/react";
import { type ChangeEvent, type ComponentProps, useEffect, useRef, useState } from "react";
import { prepareBody } from "@/application/pages/page-crdt.client";
import {
  updatePage,
  report,
  uploadAttachment,
  attachmentUrl,
  pageDocument,
  useVault,
  markPageDirty,
} from "@/application/vault.client";
import { Icon } from "@/ui/icon";
import { type Item } from "@veylo/core";
import editorStyles from "@/ui/editor/editor.css?url";
import { observeChecklistNames } from "@/ui/editor/checklist-accessibility.client";

function useEditorModel(item: Pick<Item, "id">, readOnly: boolean) {
  const [resources] = useState(() => ({ urls: new Set<string>(), generation: 0 }));
  const page = pageDocument(item.id);
  useEffect(() => prepareBody(page), [page]);
  const editor = useCreateBlockNote(
    withCollaboration({
      collaboration: {
        fragment: page.doc.getXmlFragment("body"),
        user: { name: "この端末", color: "#2563eb" },
      },
      dictionary: ja,
      domAttributes: { editor: { "aria-label": "ページ本文" } },
      extensions: [keepColorsOnEnter],
      uploadFile: (file) => uploadAttachment(file, item),
      resolveFileUrl: async (value) => {
        if (value === "") return "";
        const epoch = resources.generation;
        const url = await attachmentUrl(value);
        if (epoch !== resources.generation) {
          URL.revokeObjectURL(url);
        } else resources.urls.add(url);
        return url;
      },
    }),
    [page.doc],
  );
  useEffect(() => {
    let disconnect: (() => void) | undefined;
    const observe = () => {
      disconnect?.();
      if (editor.domElement) disconnect = observeChecklistNames(editor.domElement);
    };
    observe();
    const unsubscribe = editor.onMount(observe);
    return () => {
      unsubscribe();
      disconnect?.();
    };
  }, [editor]);
  useEffect(
    () => () => {
      resources.generation++;
      for (const url of resources.urls) URL.revokeObjectURL(url);
      resources.urls.clear();
    },
    [resources],
  );
  const dirty = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => {
    const flush = () => {
      clearTimeout(timer.current);
      timer.current = undefined;
      if (!dirty.current || useVault.getState().phase !== "open") return;
      dirty.current = false;
      try {
        updatePage(item.id, { blocks: editor.document }).catch((e) => {
          dirty.current = true;
          report(e);
        });
      } catch (e) {
        dirty.current = true;
        report(e);
      }
    };
    const unsubscribe = readOnly
      ? undefined
      : editor.onChange(() => {
          dirty.current = true;
          markPageDirty(item.id);
          timer.current ??= setTimeout(flush, 450);
        }, false);
    const visibility = () => {
      if (document.hidden) flush();
    };
    window.addEventListener("veylo:flush", flush);
    window.addEventListener("pagehide", flush);
    document.addEventListener("visibilitychange", visibility);
    return () => {
      flush();
      unsubscribe?.();
      window.removeEventListener("veylo:flush", flush);
      window.removeEventListener("pagehide", flush);
      document.removeEventListener("visibilitychange", visibility);
    };
  }, [editor, item.id, readOnly]);
  return editor;
}

function useKeepMobileCaretVisible() {
  const editor = useBlockNoteEditor();
  useEffect(() => {
    const viewport = window.visualViewport;
    if (!viewport) return;
    let frame = 0;
    const revealCaret = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        if (!editor.domElement || !editor.isFocused()) return;
        const view = editor.prosemirrorView;
        const { selection } = view.state;
        if (!selection.empty || !selection.$from.parent.isTextblock) return;
        const toolbar = document.querySelector<HTMLElement>(".bn-mobile-formatting-toolbar");
        if (!toolbar) return;
        const caret = view.coordsAtPos(selection.head);
        const toolbarTop =
          viewport.offsetTop + viewport.height - toolbar.offsetHeight / viewport.scale;
        const overlap = caret.bottom - toolbarTop + 8;
        if (overlap > 0) window.scrollBy({ top: overlap, behavior: "instant" });
      });
    };
    viewport.addEventListener("resize", revealCaret);
    document.addEventListener("selectionchange", revealCaret);
    revealCaret();
    return () => {
      cancelAnimationFrame(frame);
      viewport.removeEventListener("resize", revealCaret);
      document.removeEventListener("selectionchange", revealCaret);
    };
  }, [editor]);
}

export default function Editor({
  item,
  dark,
  readOnly,
}: {
  item: Pick<Item, "id">;
  dark: boolean;
  readOnly: boolean;
}) {
  const editor = useEditorModel(item, readOnly);
  const compact = useMediaQuery("(max-width: 960px)");
  return (
    <>
      <link rel="stylesheet" href={editorStyles} />
      <ComponentsContext.Provider value={editorComponents}>
        <BlockNoteViewRaw
          className="bn-ariakit veylo-editor"
          editor={editor}
          editable={!readOnly}
          theme={dark ? "dark" : "light"}
          sideMenu={false}
          formattingToolbar={!readOnly && !compact}
        >
          {!readOnly &&
            (compact ? (
              <CompactFormattingToolbarController />
            ) : (
              <SideMenuController floatingUIOptions={floatingUIOptions} />
            ))}
        </BlockNoteViewRaw>
      </ComponentsContext.Provider>
    </>
  );
}

function CompactFormattingToolbarController() {
  const touch = useMediaQuery("(any-pointer: coarse)");
  const keyboardOpen = useVirtualKeyboard();
  return touch && keyboardOpen ? (
    <MobileFormattingToolbarController formattingToolbar={MobileCompactFormattingToolbar} />
  ) : (
    <DesktopFormattingToolbarController formattingToolbar={CompactFormattingToolbar} />
  );
}

function MobileCompactFormattingToolbar() {
  useKeepMobileCaretVisible();
  return <CompactFormattingToolbar />;
}

function useOpenBlockMenu() {
  const editor = useBlockNoteEditor();
  const suggestionMenu = useExtension(SuggestionMenu);

  return () => {
    const { block } = editor.getTextCursorPosition();
    const target =
      Array.isArray(block.content) && block.content.length === 0
        ? block
        : editor.insertBlocks([{ type: "paragraph" }], block, "after")[0];
    editor.setTextCursorPosition(target);
    suggestionMenu.openSuggestionMenu("/");
  };
}

function CompactFormattingToolbar() {
  const openBlockMenu = useOpenBlockMenu();
  return (
    <FormattingToolbar>
      <components.FormattingToolbar.Button
        label={ja.side_menu.add_block_label}
        mainTooltip={ja.side_menu.add_block_label}
        icon={<Icon name="plus" size={16} />}
        onClick={openBlockMenu}
      />
      {getFormattingToolbarItems()}
    </FormattingToolbar>
  );
}

type AttachmentInputProps = ComponentProps<Components["FilePanel"]["FileInput"]>;

function selectAttachmentFile(onChange: AttachmentInputProps["onChange"]) {
  return (event: ChangeEvent<HTMLInputElement>) => onChange(event.currentTarget.files?.[0] ?? null);
}

function AttachmentInput({ accept, placeholder, onChange }: AttachmentInputProps) {
  const selectFile = selectAttachmentFile(onChange);
  return (
    <label className="editor-attachment-picker">
      <input className="bn-visually-hidden" type="file" accept={accept} onChange={selectFile} />
      <Icon name="upload" size={16} />
      {placeholder}
    </label>
  );
}

const editorComponents: Components = {
  ...components,
  FilePanel: { ...components.FilePanel, FileInput: AttachmentInput },
};

const keepColorsOnEnter = createExtension({
  key: "keepColorsOnEnter",
  keyboardShortcuts: {
    Enter: ({ editor: candidateEditor }) => {
      const previous = candidateEditor.getTextCursorPosition().block;
      const { storedMarks, selection } = candidateEditor.prosemirrorState;
      const colors = (storedMarks ?? selection.$to.marks()).filter(
        ({ type }) => type.name === "textColor" || type.name === "backgroundColor",
      ); // Restore colors after BlockNote's standard Enter handler splits the block.
      queueMicrotask(() => {
        const current = candidateEditor.getTextCursorPosition().block;
        if (current.id === previous.id || !Array.isArray(current.content)) return;
        candidateEditor.transact((tr) => {
          if (
            typeof previous.props.textColor === "string" &&
            "textColor" in current.props &&
            typeof previous.props.backgroundColor === "string" &&
            "backgroundColor" in current.props &&
            (previous.props.textColor !== current.props.textColor ||
              previous.props.backgroundColor !== current.props.backgroundColor)
          ) {
            candidateEditor.updateBlock(current, {
              props: {
                textColor: previous.props.textColor,
                backgroundColor: previous.props.backgroundColor,
              },
            });
          }
          tr.removeStoredMark(tr.doc.type.schema.marks.textColor);
          tr.removeStoredMark(tr.doc.type.schema.marks.backgroundColor);
          for (const color of colors) tr.addStoredMark(color);
        });
      });
      return false;
    },
  },
});
const floatingUIOptions: NonNullable<
  ComponentProps<typeof SideMenuController>["floatingUIOptions"]
> = {
  useFloatingOptions: {
    placement: "left",
    middleware: [
      {
        name: "blockContentCenter",
        fn: ({ elements, y }) => {
          const reference = elements.reference;
          const block = reference instanceof Element ? reference : reference.contextElement;
          const content = block?.querySelector(".bn-block-content");
          if (!block || !content) return {}; // Center on this block's content, excluding nested child blocks.
          const blockRect = block.getBoundingClientRect();
          const contentRect = content.getBoundingClientRect();
          return {
            y: y + (contentRect.top + contentRect.bottom - blockRect.top - blockRect.bottom) / 2,
          };
        },
      },
    ],
  },
};

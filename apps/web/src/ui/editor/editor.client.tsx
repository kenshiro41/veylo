import { components } from "@blocknote/ariakit";
import { ja } from "@blocknote/core/locales";
import { withCollaboration } from "@blocknote/core/yjs";
import {
  BlockNoteViewRaw,
  type Components,
  ComponentsContext,
  SideMenuController,
  useCreateBlockNote,
} from "@blocknote/react";
import { type ChangeEvent, type ComponentProps, useEffect, useState } from "react";
import * as Y from "yjs";
import { prepareBody } from "@/application/pages/page-crdt.client";
import {
  updatePage,
  report,
  uploadAttachment,
  attachmentUrl,
  releaseAttachmentUrl,
  pageDocument,
  useVault,
  markPageDirty,
} from "@/application/vault.client";
import { editorSchema } from "@/ui/editor/checklist-accessibility.client";
import { keepColorsOnEnter, restoreYUndoOnRemount } from "@/ui/editor/editor-extensions.client";
import { CompactFormattingToolbarController } from "@/ui/editor/editor-toolbar.client";
import { type EditorSearchTarget } from "@/ui/editor/page-find-dom.client";
import { useMediaQuery } from "@/ui/hooks/use-media-query";
import { Icon } from "@/ui/primitives/icon";
import { type Item } from "@veylo/core";
import styles from "@/ui/editor/editor.module.css";

function createAttachmentUrls() {
  const urls = new Set<string>();
  let generation = 0;
  const resolve = async (value: string) => {
    if (value === "") return "";
    const epoch = generation;
    const url = await attachmentUrl(value);
    if (epoch !== generation) releaseAttachmentUrl(url);
    else urls.add(url);
    return url;
  };
  const release = () => {
    generation++;
    for (const url of urls) releaseAttachmentUrl(url);
    urls.clear();
  };
  return { resolve, release };
}

function usePageEditor(item: Pick<Item, "id">) {
  const [attachments] = useState(createAttachmentUrls);
  const page = pageDocument(item.id);
  useEffect(() => prepareBody(page), [page]);
  const editor = useCreateBlockNote(
    withCollaboration({
      collaboration: {
        fragment: page.doc.getXmlFragment("body"),
        user: { name: "この端末", color: "#2563eb" },
      },
      schema: editorSchema,
      dictionary: ja,
      domAttributes: { editor: { "aria-label": "ページ本文" } },
      extensions: [keepColorsOnEnter, restoreYUndoOnRemount],
      uploadFile: (file) => uploadAttachment(file, item),
      resolveFileUrl: attachments.resolve,
    }),
    [page.doc],
  );
  useEffect(() => attachments.release, [attachments]);
  return { editor, doc: page.doc };
}

function useEditorSave(
  editor: ReturnType<typeof usePageEditor>["editor"],
  doc: Y.Doc,
  itemId: string,
  readOnly: boolean,
) {
  useEffect(() => {
    let pendingEdit = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const flush = () => {
      clearTimeout(timer);
      timer = undefined;
      if (!pendingEdit || useVault.getState().phase !== "open") return;
      pendingEdit = false;
      try {
        // VaultPages owns submitted writes, failure reporting and retries.
        updatePage(itemId, { blocks: editor.document }).catch(() => {});
      } catch (error) {
        pendingEdit = true;
        report(error);
      }
    };
    const markDirty = () => {
      pendingEdit = true;
      markPageDirty(itemId);
      timer ??= setTimeout(flush, 450);
    };
    const unsubscribe = readOnly ? undefined : editor.onChange(markDirty, false);
    const onUndoRedo = (transaction: Y.Transaction) => {
      // BlockNote's onChange(..., false) filters y-sync$ transactions including local Undo/Redo.
      if (transaction.origin instanceof Y.UndoManager && transaction.changedParentTypes.size > 0) {
        markDirty();
      }
    };
    if (!readOnly) doc.on("afterTransaction", onUndoRedo);
    const visibility = () => {
      if (document.hidden) flush();
    };
    window.addEventListener("veylo:flush", flush);
    window.addEventListener("pagehide", flush);
    document.addEventListener("visibilitychange", visibility);
    return () => {
      flush();
      unsubscribe?.();
      if (!readOnly) doc.off("afterTransaction", onUndoRedo);
      window.removeEventListener("veylo:flush", flush);
      window.removeEventListener("pagehide", flush);
      document.removeEventListener("visibilitychange", visibility);
    };
  }, [doc, editor, itemId, readOnly]);
}

function useEditorSearchTarget(
  editor: ReturnType<typeof usePageEditor>["editor"],
  doc: Y.Doc,
  onSearchTargetChange?: (target: EditorSearchTarget | null) => void,
) {
  useEffect(() => {
    if (!onSearchTargetChange) return;
    const target: EditorSearchTarget = {
      getDoc: () => editor.prosemirrorState.doc,
      domAtPos: (pos) => editor.prosemirrorView.domAtPos(pos),
      subscribe: (listener) => {
        let scheduled = false;
        let active = true;
        const notify = () => {
          if (scheduled || !active) return;
          scheduled = true;
          queueMicrotask(() => {
            scheduled = false;
            if (active) listener();
          });
        };
        const unsubscribeEditor = editor.onChange(notify, true);
        doc.on("afterTransaction", notify);
        return () => {
          active = false;
          unsubscribeEditor();
          doc.off("afterTransaction", notify);
        };
      },
    };
    onSearchTargetChange(target);
    return () => onSearchTargetChange(null);
  }, [doc, editor, onSearchTargetChange]);
}

export default function Editor({
  item,
  dark,
  readOnly,
  onSearchTargetChange,
}: {
  item: Pick<Item, "id">;
  dark: boolean;
  readOnly: boolean;
  onSearchTargetChange?: (target: EditorSearchTarget | null) => void;
}) {
  const { editor, doc } = usePageEditor(item);
  useEditorSave(editor, doc, item.id, readOnly);
  useEditorSearchTarget(editor, doc, onSearchTargetChange);
  const compact = useMediaQuery("(max-width: 960px)");
  return (
    <ComponentsContext.Provider value={editorComponents}>
      <BlockNoteViewRaw
        className={`veylo-editor ${styles.root}`}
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
  );
}

type AttachmentInputProps = ComponentProps<Components["FilePanel"]["FileInput"]>;

function selectAttachmentFile(onChange: AttachmentInputProps["onChange"]) {
  return (event: ChangeEvent<HTMLInputElement>) => onChange(event.currentTarget.files?.[0] ?? null);
}

function AttachmentInput({ accept, placeholder, onChange }: AttachmentInputProps) {
  const selectFile = selectAttachmentFile(onChange);
  return (
    <label className={styles.attachmentPicker}>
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

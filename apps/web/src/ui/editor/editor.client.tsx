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
import { editorSchema } from "@/ui/editor/checklist-accessibility.client";
import { keepColorsOnEnter } from "@/ui/editor/editor-extensions.client";
import { CompactFormattingToolbarController } from "@/ui/editor/editor-toolbar.client";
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
    if (epoch !== generation) URL.revokeObjectURL(url);
    else urls.add(url);
    return url;
  };
  const release = () => {
    generation++;
    for (const url of urls) URL.revokeObjectURL(url);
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
      extensions: [keepColorsOnEnter],
      uploadFile: (file) => uploadAttachment(file, item),
      resolveFileUrl: attachments.resolve,
    }),
    [page.doc],
  );
  useEffect(() => attachments.release, [attachments]);
  return editor;
}

function useEditorSave(
  editor: ReturnType<typeof usePageEditor>,
  itemId: string,
  readOnly: boolean,
) {
  const owner = useRef<{ editor: typeof editor; itemId: string; dirty: boolean } | undefined>(
    undefined,
  );
  useEffect(() => {
    const previous = owner.current;
    const save =
      previous?.editor === editor && previous.itemId === itemId
        ? previous
        : { editor, itemId, dirty: false };
    owner.current = save;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const failed = (error: unknown) => {
      save.dirty = true;
      report(error);
    };
    const flush = () => {
      clearTimeout(timer);
      timer = undefined;
      if (!save.dirty || useVault.getState().phase !== "open") return;
      save.dirty = false;
      try {
        updatePage(itemId, { blocks: editor.document }).catch(failed);
      } catch (error) {
        failed(error);
      }
    };
    const unsubscribe = readOnly
      ? undefined
      : editor.onChange(() => {
          save.dirty = true;
          markPageDirty(itemId);
          timer ??= setTimeout(flush, 450);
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
  }, [editor, itemId, readOnly]);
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
  const editor = usePageEditor(item);
  useEditorSave(editor, item.id, readOnly);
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

import { useEffect, useRef, useState } from "react";
import { SideMenuController, useCreateBlockNote } from "@blocknote/react";
import { BlockNoteView } from "@blocknote/ariakit";
import { createExtension } from "@blocknote/core";
import { ja } from "@blocknote/core/locales";
import { withCollaboration } from "@blocknote/core/yjs";
import type { Item } from "@veylo/core";
import {
  updatePage,
  report,
  uploadAttachment,
  attachmentUrl,
  pageDocument,
  watchPage,
  useVault,
  markPageDirty,
} from "../application/vault.client";
import { prepareBody } from "../application/page-crdt.client";
import "@blocknote/ariakit/style.css";
import "./editor.css";

export default function Editor({ item, dark }: { item: Item; dark: boolean }) {
  const [resources] = useState(() => ({ urls: new Set<string>(), generation: 0 }));
  const page = pageDocument(item.id);
  useEffect(() => prepareBody(page), [page]);
  const cloud = useVault((state) => state.cloud);
  const approved = useVault((state) => state.approved);
  useEffect(() => watchPage(item.id), [item.id, cloud, approved]);
  const editor = useCreateBlockNote(
    withCollaboration({
      collaboration: {
        fragment: page.doc.getXmlFragment("body"),
        user: { name: "この端末", color: "#2563eb" },
      },
      dictionary: ja,
      extensions: [
        createExtension({
          key: "keepColorsOnEnter",
          keyboardShortcuts: {
            Enter: ({ editor }) => {
              const previous = editor.getTextCursorPosition().block;
              const { storedMarks, selection } = editor.prosemirrorState;
              const colors = (storedMarks ?? selection.$to.marks()).filter(
                ({ type }) => type.name === "textColor" || type.name === "backgroundColor",
              );
              // Restore colors after BlockNote's standard Enter handler splits the block.
              queueMicrotask(() => {
                const current = editor.getTextCursorPosition().block;
                if (current.id === previous.id || !Array.isArray(current.content)) return;
                editor.transact((tr) => {
                  if (
                    typeof previous.props.textColor === "string" &&
                    "textColor" in current.props &&
                    typeof previous.props.backgroundColor === "string" &&
                    "backgroundColor" in current.props &&
                    (previous.props.textColor !== current.props.textColor ||
                      previous.props.backgroundColor !== current.props.backgroundColor)
                  ) {
                    editor.updateBlock(current, {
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
        }),
      ],
      uploadFile: (file) => uploadAttachment(file, item),
      resolveFileUrl: async (value) => {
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
  const dirty = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => {
    const flush = () => {
      clearTimeout(timer.current);
      if (!dirty.current || useVault.getState().phase !== "open") return;
      dirty.current = false;
      try {
        void updatePage(item.id, { blocks: editor.document }).catch((e) => {
          dirty.current = true;
          report(e);
        });
      } catch (e) {
        dirty.current = true;
        report(e);
      }
    };
    const unsubscribe = editor.onChange(() => {
      dirty.current = true;
      markPageDirty(item.id);
      clearTimeout(timer.current);
      timer.current = setTimeout(flush, 450);
    }, false);
    const visibility = () => {
      if (document.hidden) flush();
    };
    window.addEventListener("veylo:flush", flush);
    window.addEventListener("pagehide", flush);
    document.addEventListener("visibilitychange", visibility);
    return () => {
      resources.generation++;
      flush();
      unsubscribe();
      window.removeEventListener("veylo:flush", flush);
      window.removeEventListener("pagehide", flush);
      document.removeEventListener("visibilitychange", visibility);
      for (const url of resources.urls) URL.revokeObjectURL(url);
      resources.urls.clear();
    };
  }, [editor, item.id, resources]);
  return (
    <BlockNoteView editor={editor} theme={dark ? "dark" : "light"} sideMenu={false}>
      <SideMenuController
        floatingUIOptions={{
          useFloatingOptions: {
            placement: "left",
            middleware: [
              {
                name: "blockContentCenter",
                fn: ({ elements, y }) => {
                  const reference = elements.reference;
                  const block = reference instanceof Element ? reference : reference.contextElement;
                  const content = block?.querySelector(".bn-block-content");
                  if (!block || !content) return {};
                  // Center on this block's content, excluding nested child blocks.
                  const blockRect = block.getBoundingClientRect();
                  const contentRect = content.getBoundingClientRect();
                  return {
                    y:
                      y +
                      (contentRect.top + contentRect.bottom - blockRect.top - blockRect.bottom) / 2,
                  };
                },
              },
            ],
          },
        }}
      />
    </BlockNoteView>
  );
}

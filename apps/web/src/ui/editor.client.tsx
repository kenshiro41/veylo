import { useEffect, useRef } from "react";
import { useCreateBlockNote } from "@blocknote/react";
import { BlockNoteView } from "@blocknote/ariakit";
import { createExtension } from "@blocknote/core";
import { ja } from "@blocknote/core/locales";
import { withCollaboration } from "@blocknote/core/yjs";
import type { Item } from "@veylo/core";
import {
  save,
  report,
  uploadAttachment,
  attachmentUrl,
  pageDocument,
  watchPage,
  useVault,
} from "../application/vault.client";
import { prepareBody } from "../application/page-crdt.client";
import "@blocknote/ariakit/style.css";

export default function Editor({ item, dark }: { item: Item; dark: boolean }) {
  const latest = useRef(item);
  latest.current = item;
  const urls = useRef(new Set<string>());
  const page = pageDocument(item.id);
  prepareBody(page);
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
                    "textColor" in previous.props &&
                    "textColor" in current.props &&
                    "backgroundColor" in previous.props &&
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
      uploadFile: (file) => uploadAttachment(file, latest.current),
      resolveFileUrl: async (value) => {
        const url = await attachmentUrl(value);
        urls.current.add(url);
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
      if (!dirty.current) return;
      dirty.current = false;
      try {
        void save({ ...latest.current, blocks: editor.document }).catch((e) => {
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
      flush();
      unsubscribe();
      window.removeEventListener("veylo:flush", flush);
      window.removeEventListener("pagehide", flush);
      document.removeEventListener("visibilitychange", visibility);
      for (const url of urls.current) URL.revokeObjectURL(url);
      urls.current.clear();
    };
  }, [editor]);
  return <BlockNoteView editor={editor} theme={dark ? "dark" : "light"} />;
}

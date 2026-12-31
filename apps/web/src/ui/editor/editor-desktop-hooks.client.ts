import { useEffect } from "react";
import type * as Y from "yjs";
import { isMemberTarget, memberLabel } from "@/application/pages/member-mention.client";
import { resolvePageMentionDisplay } from "@/application/pages/page-links-model";
import { useVault } from "@/application/vault.client";
import {
  extractOutlineHeadings,
  type OutlineHeadingEntry,
  outlineEntriesEqual,
} from "@/ui/editor/document-outline";
import { type EditorOutlineTarget } from "@/ui/editor/document-outline-dom.client";
import type { VeyloEditor } from "@/ui/editor/editor-commands.client";
import { setEditorTextSelection } from "@/ui/editor/editor-table-context.client";
import type { EditorReplaceTarget } from "@/ui/editor/page-find-dom.client";

export type EditorBodyHandle = {
  focusStart: () => void;
  getSelectionRange: () => { anchor: number; head: number } | null;
  restoreSelectionRange: (anchor: number, head: number) => void;
  isFocused: () => boolean;
};

export function useEditorReplaceTarget(
  editor: VeyloEditor,
  readOnly: boolean,
  onReplaceTargetChange?: (target: EditorReplaceTarget | null) => void,
) {
  useEffect(() => {
    if (!onReplaceTargetChange) return;
    if (readOnly) {
      onReplaceTargetChange(null);
      return;
    }
    const target: EditorReplaceTarget = {
      replaceRange: (from, to, replacement) => {
        if (!editor.isEditable) return false;
        const size = editor.prosemirrorState.doc.content.size;
        if (from < 0 || to > size || from > to) return false;
        editor.transact((tr) => {
          tr.insertText(replacement, from, to);
        });
        return true;
      },
      replaceAllRanges: (ranges, replacement) => {
        if (!editor.isEditable || ranges.length === 0) return 0;
        const size = editor.prosemirrorState.doc.content.size;
        const sorted = ranges
          .filter((range) => range.from >= 0 && range.to <= size && range.from <= range.to)
          .toSorted((a, b) => b.from - a.from);
        if (sorted.length === 0) return 0;
        editor.transact((tr) => {
          for (const range of sorted) {
            tr.insertText(replacement, range.from, range.to);
          }
        });
        return sorted.length;
      },
    };
    onReplaceTargetChange(target);
    return () => onReplaceTargetChange(null);
  }, [editor, readOnly, onReplaceTargetChange]);
}

export function useEditorBodyHandle(
  editor: VeyloEditor,
  onBodyHandleChange?: (handle: EditorBodyHandle | null) => void,
  onBodySelectionChange?: (range: { anchor: number; head: number }) => void,
) {
  useEffect(() => {
    if (!onBodyHandleChange) return;
    const handle: EditorBodyHandle = {
      focusStart: () => {
        const firstBlock = editor.document.at(0);
        if (firstBlock) {
          if (editor.schema.blockSchema[firstBlock.type].content === "inline") {
            editor.setTextCursorPosition(firstBlock.id, "start");
          } else {
            editor.setTextCursorPosition(firstBlock.id);
          }
        }
        editor.focus();
      },
      getSelectionRange: () => {
        const { anchor, head } = editor.prosemirrorState.selection;
        return { anchor, head };
      },
      restoreSelectionRange: (anchor, head) => {
        if (!editor.isEditable) return;
        const maxPos = Math.max(1, editor.prosemirrorState.doc.content.size - 1);
        const clampedPos = Math.min(maxPos, Math.max(1, Math.min(anchor, head)));
        try {
          setEditorTextSelection(editor, clampedPos);
        } catch {
          // Document may have been restructured remotely via CRDT; fall back safely without throwing.
        }
      },
      isFocused: () => editor.isFocused(),
    };
    onBodyHandleChange(handle);
    return () => onBodyHandleChange(null);
  }, [editor, onBodyHandleChange]);

  useEffect(() => {
    if (!onBodySelectionChange) return;
    return editor.onSelectionChange(() => {
      const { anchor, head } = editor.prosemirrorState.selection;
      onBodySelectionChange({ anchor, head });
    }, true);
  }, [editor, onBodySelectionChange]);
}

function resolveOutlineMentionTitle(pageId: string, fallbackTitle: string): string {
  const vaultState = useVault.getState();
  if (isMemberTarget(pageId)) return memberLabel(vaultState, pageId);
  const items = vaultState.phase === "open" ? vaultState.items : [];
  return resolvePageMentionDisplay({ pageId, fallbackTitle }, items).title;
}

export function useEditorOutlineTarget(
  editor: VeyloEditor,
  doc: Y.Doc,
  onOutlineTargetChange?: (target: EditorOutlineTarget | null) => void,
) {
  useEffect(() => {
    if (!onOutlineTargetChange) return;
    let cachedHeadings: OutlineHeadingEntry[] = [];
    const target: EditorOutlineTarget = {
      getHeadings: () => {
        const next = extractOutlineHeadings(editor.document, resolveOutlineMentionTitle);
        if (!outlineEntriesEqual(cachedHeadings, next)) {
          cachedHeadings = next;
        }
        return cachedHeadings;
      },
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
      getHeadingElement: (headingId) => {
        if (!editor.domElement) return null;
        return (
          Array.from(editor.domElement.querySelectorAll<HTMLElement>("[data-id]")).find(
            (el) => el.dataset.id === headingId,
          ) ?? null
        );
      },
    };
    onOutlineTargetChange(target);
    return () => onOutlineTargetChange(null);
  }, [doc, editor, onOutlineTargetChange]);
}

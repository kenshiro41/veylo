import { type RefObject, useEffect, useRef } from "react";
import { useVault } from "@/application/vault.client";
import type { EditorBodyHandle } from "@/ui/editor/editor-desktop-hooks.client";
import { type QuickOpenScopeBoundary, quickOpenScopeChanged } from "@/ui/panel";

const MAX_REMEMBERED_PAGES = 64;

export type EditorPositionScope = QuickOpenScopeBoundary & {
  phase: string;
};

export type SavedEditorPosition = {
  scrollY: number;
  focusTarget: "title" | "body" | "none";
  titleStart?: number;
  titleEnd?: number;
  bodyAnchor?: number;
  bodyHead?: number;
};

export type EditorPositionMemory = {
  syncScope: (scope: EditorPositionScope) => void;
  save: (pageId: string, position: SavedEditorPosition, scope: EditorPositionScope) => void;
  read: (pageId: string, scope: EditorPositionScope) => SavedEditorPosition | null;
  remove: (pageId: string) => void;
  clear: () => void;
  size: () => number;
};

function cloneScope(scope: EditorPositionScope): EditorPositionScope {
  return {
    phase: scope.phase,
    accountId: scope.accountId,
    workspaceId: scope.workspaceId,
    session: scope.session
      ? {
          userId: scope.session.userId,
          deviceId: scope.session.deviceId,
          approved: scope.session.approved,
        }
      : null,
  };
}

function clampNonNegativeInt(value: number): number {
  if (!Number.isFinite(value) || value < 0) return 0;
  return Math.round(value);
}

function normalizePosition(position: SavedEditorPosition): SavedEditorPosition {
  const next: SavedEditorPosition = {
    scrollY: clampNonNegativeInt(position.scrollY),
    focusTarget: position.focusTarget,
  };
  if (position.titleStart !== undefined && position.titleEnd !== undefined) {
    next.titleStart = clampNonNegativeInt(position.titleStart);
    next.titleEnd = clampNonNegativeInt(position.titleEnd);
  }
  if (position.bodyAnchor !== undefined && position.bodyHead !== undefined) {
    next.bodyAnchor = clampNonNegativeInt(position.bodyAnchor);
    next.bodyHead = clampNonNegativeInt(position.bodyHead);
  }
  return next;
}

/**
 * In-memory only per-page edit cursor and scroll position store.
 * Stores numeric coordinates only (never plaintext, never persisted) and clears immediately
 * on lock, logout, account switch, workspace switch, or session invalidation.
 */
export function createEditorPositionMemory(): EditorPositionMemory {
  const entries = new Map<string, SavedEditorPosition>();
  let lastScope: EditorPositionScope | null = null;

  const clear = () => {
    entries.clear();
    lastScope = null;
  };

  const syncScope = (scope: EditorPositionScope) => {
    if (scope.phase !== "open") {
      clear();
      return;
    }
    if (lastScope && quickOpenScopeChanged(lastScope, scope)) {
      entries.clear();
    }
    lastScope = cloneScope(scope);
  };

  const save = (pageId: string, position: SavedEditorPosition, scope: EditorPositionScope) => {
    syncScope(scope);
    if (scope.phase !== "open") return;
    entries.delete(pageId);
    entries.set(pageId, normalizePosition(position));
    while (entries.size > MAX_REMEMBERED_PAGES) {
      const oldestKey = entries.keys().next().value;
      if (oldestKey === undefined) break;
      entries.delete(oldestKey);
    }
  };

  const read = (pageId: string, scope: EditorPositionScope): SavedEditorPosition | null => {
    syncScope(scope);
    if (scope.phase !== "open") return null;
    const saved = entries.get(pageId);
    if (!saved) return null;
    // Refresh LRU order.
    entries.delete(pageId);
    entries.set(pageId, saved);
    return { ...saved };
  };

  const remove = (pageId: string) => {
    entries.delete(pageId);
  };

  return {
    syncScope,
    save,
    read,
    remove,
    clear,
    size: () => entries.size,
  };
}

export const editorPositionMemory = createEditorPositionMemory();

let lifecycleBound = false;

function ensureLifecycleBound() {
  if (lifecycleBound) return;
  lifecycleBound = true;
  useVault.subscribe((state) => {
    editorPositionMemory.syncScope(state);
  });
  if (typeof window !== "undefined") {
    window.addEventListener("veylo:locked", () => {
      editorPositionMemory.clear();
    });
  }
}

export function savePageEditorPosition(pageId: string, position: SavedEditorPosition): void {
  ensureLifecycleBound();
  editorPositionMemory.save(pageId, position, useVault.getState());
}

export function readPageEditorPosition(pageId: string): SavedEditorPosition | null {
  ensureLifecycleBound();
  return editorPositionMemory.read(pageId, useVault.getState());
}

function restoreSavedPosition({
  saved,
  readOnly,
  titleInputRef,
  bodyHandleRef,
}: {
  saved: SavedEditorPosition;
  readOnly: boolean;
  titleInputRef: RefObject<HTMLTextAreaElement | null>;
  bodyHandleRef: RefObject<EditorBodyHandle | null>;
}) {
  if (saved.scrollY > 0) {
    window.scrollTo({ top: saved.scrollY, behavior: "instant" });
  }
  if (readOnly) return;
  if (
    saved.focusTarget === "body" &&
    saved.bodyAnchor !== undefined &&
    saved.bodyHead !== undefined
  ) {
    bodyHandleRef.current?.restoreSelectionRange(saved.bodyAnchor, saved.bodyHead);
    return;
  }
  if (
    saved.focusTarget === "title" &&
    saved.titleStart !== undefined &&
    saved.titleEnd !== undefined &&
    titleInputRef.current &&
    document.activeElement === titleInputRef.current
  ) {
    const max = titleInputRef.current.value.length;
    titleInputRef.current.setSelectionRange(
      Math.min(max, saved.titleStart),
      Math.min(max, saved.titleEnd),
    );
  }
}

export function useDocumentPositionMemory({
  itemId,
  readOnly,
  docReady,
  titleInputRef,
  bodyHandleRef,
}: {
  itemId: string;
  readOnly: boolean;
  docReady: boolean;
  titleInputRef: RefObject<HTMLTextAreaElement | null>;
  bodyHandleRef: RefObject<EditorBodyHandle | null>;
}) {
  const latestRef = useRef<SavedEditorPosition>({ scrollY: 0, focusTarget: "none" });
  const restoredRef = useRef(false);

  const onBodySelectionChange = (range: { anchor: number; head: number }) => {
    latestRef.current = {
      ...latestRef.current,
      scrollY: window.scrollY,
      focusTarget: "body",
      bodyAnchor: range.anchor,
      bodyHead: range.head,
    };
  };

  useEffect(() => {
    const captureTitle = () => {
      const titleEl = titleInputRef.current;
      if (!titleEl || document.activeElement !== titleEl) return;
      latestRef.current = {
        ...latestRef.current,
        scrollY: window.scrollY,
        focusTarget: "title",
        titleStart: titleEl.selectionStart,
        titleEnd: titleEl.selectionEnd,
      };
    };
    const captureScroll = () => {
      latestRef.current = { ...latestRef.current, scrollY: window.scrollY };
    };
    const commitSnapshot = () => {
      captureTitle();
      const bodyRange = bodyHandleRef.current?.isFocused()
        ? bodyHandleRef.current.getSelectionRange()
        : null;
      if (bodyRange) {
        latestRef.current = {
          ...latestRef.current,
          scrollY: window.scrollY,
          focusTarget: "body",
          bodyAnchor: bodyRange.anchor,
          bodyHead: bodyRange.head,
        };
      }
      savePageEditorPosition(itemId, { ...latestRef.current, scrollY: window.scrollY });
    };
    window.addEventListener("scroll", captureScroll, { passive: true });
    document.addEventListener("selectionchange", captureTitle);
    window.addEventListener("veylo:flush", commitSnapshot);
    return () => {
      commitSnapshot();
      window.removeEventListener("scroll", captureScroll);
      document.removeEventListener("selectionchange", captureTitle);
      window.removeEventListener("veylo:flush", commitSnapshot);
    };
  }, [itemId, titleInputRef, bodyHandleRef]);

  useEffect(() => {
    if (!docReady || restoredRef.current) return;
    const saved = readPageEditorPosition(itemId);
    restoredRef.current = true;
    if (!saved) return;
    const frame = requestAnimationFrame(() =>
      restoreSavedPosition({ saved, readOnly, titleInputRef, bodyHandleRef }),
    );
    return () => cancelAnimationFrame(frame);
  }, [itemId, readOnly, docReady, titleInputRef, bodyHandleRef]);

  return { onBodySelectionChange };
}

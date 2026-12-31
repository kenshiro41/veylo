import { type RefObject, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { type OutlineHeadingEntry } from "@/ui/editor/document-outline";
import {
  type EditorOutlineTarget,
  measureActiveOutlineHeading,
  prefersReducedMotion,
  restoreOutlineFocus,
  scrollToHeadingElement,
} from "@/ui/editor/document-outline-dom.client";

const CLICK_LOCK_DURATION_MS = 700;

type PinnedHeading = {
  id: string;
  expiresAt: number;
};

const EMPTY_HEADINGS: OutlineHeadingEntry[] = [];
const noopSubscribe = () => () => {};
const getEmptyHeadings = () => EMPTY_HEADINGS;

function useOutlineHeadings(
  open: boolean,
  target: EditorOutlineTarget | null,
): OutlineHeadingEntry[] {
  return useSyncExternalStore(
    open && target ? target.subscribe : noopSubscribe,
    open && target ? target.getHeadings : getEmptyHeadings,
    getEmptyHeadings,
  );
}

function useOutlineScrollSpy({
  open,
  headings,
  target,
  pinnedRef,
  setActiveId,
}: {
  open: boolean;
  headings: readonly OutlineHeadingEntry[];
  target: EditorOutlineTarget | null;
  pinnedRef: RefObject<PinnedHeading | null>;
  setActiveId: (next: string | null) => void;
}) {
  useEffect(() => {
    if (!open || !target || headings.length === 0) return;
    let frame = 0;
    const evaluate = () => {
      frame = 0;
      const pinned = pinnedRef.current;
      if (pinned && performance.now() < pinned.expiresAt) {
        if (headings.some((entry) => entry.id === pinned.id)) {
          setActiveId(pinned.id);
          return;
        }
        pinnedRef.current = null;
      }
      const next = measureActiveOutlineHeading(headings, target);
      if (next !== null) setActiveId(next);
    };
    const schedule = () => {
      if (frame !== 0) return;
      frame = requestAnimationFrame(evaluate);
    };
    const releasePin = () => {
      if (!pinnedRef.current) return;
      pinnedRef.current = null;
      schedule();
    };
    schedule();
    window.addEventListener("scroll", schedule, { passive: true });
    window.addEventListener("resize", schedule, { passive: true });
    window.addEventListener("wheel", releasePin, { passive: true });
    window.addEventListener("touchmove", releasePin, { passive: true });
    window.addEventListener("scrollend", releasePin, { passive: true });
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener("scroll", schedule);
      window.removeEventListener("resize", schedule);
      window.removeEventListener("wheel", releasePin);
      window.removeEventListener("touchmove", releasePin);
      window.removeEventListener("scrollend", releasePin);
    };
  }, [open, headings, target, pinnedRef, setActiveId]);
}

export function useDocumentOutline({
  open,
  setOpen,
  triggerRef,
  floating,
}: {
  open: boolean;
  setOpen: (next: boolean) => void;
  triggerRef: RefObject<HTMLButtonElement | null>;
  floating: boolean;
}) {
  const [outlineTarget, setOutlineTarget] = useState<EditorOutlineTarget | null>(null);
  const [trackedActiveId, setTrackedActiveId] = useState<string | null>(null);
  const pinnedRef = useRef<PinnedHeading | null>(null);

  const headings = useOutlineHeadings(open, outlineTarget);
  useOutlineScrollSpy({
    open,
    headings,
    target: outlineTarget,
    pinnedRef,
    setActiveId: setTrackedActiveId,
  });

  const activeId =
    headings.length === 0
      ? null
      : headings.some((entry) => entry.id === trackedActiveId)
        ? trackedActiveId
        : headings[0].id;

  const closeOutline = (restoreFocus = false) => {
    pinnedRef.current = null;
    setOpen(false);
    if (restoreFocus) restoreOutlineFocus(triggerRef.current);
  };

  const toggleOutline = () => {
    if (open) {
      closeOutline(false);
      return;
    }
    setOpen(true);
  };

  const selectHeading = (headingId: string) => {
    const element = outlineTarget?.getHeadingElement(headingId);
    if (!element) return;
    pinnedRef.current = prefersReducedMotion()
      ? null
      : { id: headingId, expiresAt: performance.now() + CLICK_LOCK_DURATION_MS };
    setTrackedActiveId(headingId);
    scrollToHeadingElement(element);
    if (floating) {
      setOpen(false);
    }
  };

  return {
    open,
    headings,
    activeId,
    toggleOutline,
    closeOutline,
    selectHeading,
    setOutlineTarget,
  };
}

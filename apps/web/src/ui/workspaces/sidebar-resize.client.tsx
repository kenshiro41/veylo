import { Separator } from "@ariakit/react";
import { type ComponentProps, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useMediaQuery } from "@/ui/hooks/use-media-query";
import { SectionHeading } from "@/ui/primitives/section-heading.client";
import styles from "@/ui/workspaces/sidebar-resize.module.css";

const storageKey = "veylo-sidebar-width";
const minimum = 200;
const defaultWidth = 272;
const compactQuery = "(max-width: 960px)";
const listeners = new Set<() => void>();
const maximum = () => Math.max(minimum, Math.floor(window.innerWidth * 0.45));
const clamp = (width: number) => Math.min(maximum(), Math.max(minimum, width));

function readPreferredWidth() {
  if (typeof window === "undefined") return defaultWidth;
  const saved = Number(localStorage.getItem(storageKey));
  return Number.isFinite(saved) && saved >= minimum ? saved : defaultWidth;
}

function subscribeSidebarWidth(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function writeSidebarWidth(next: number) {
  const value = clamp(next);
  localStorage.setItem(storageKey, String(value));
  for (const listener of listeners) listener();
}

function subscribeToViewport(onChange: () => void) {
  window.addEventListener("resize", onChange);
  return () => window.removeEventListener("resize", onChange);
}

export function useSidebarWidth() {
  const preferredWidth = useSyncExternalStore(
    subscribeSidebarWidth,
    readPreferredWidth,
    () => defaultWidth,
  );
  const [previewWidth, setPreviewWidth] = useState<number | null>(null);
  const maxWidth = useSyncExternalStore(subscribeToViewport, maximum, () => defaultWidth);
  return {
    width: Math.min(previewWidth ?? preferredWidth, maxWidth),
    setWidth: writeSidebarWidth,
    setPreviewWidth,
  };
}

type ResizeProps = {
  width: number;
  setWidth: (width: number) => void;
  setPreviewWidth: (width: number | null) => void;
};

function commitWidth(setWidth: ResizeProps["setWidth"], next: number) {
  setWidth(clamp(next));
}

function useWidthChange(setWidth: ResizeProps["setWidth"]) {
  const change: ComponentProps<"input">["onChange"] = (event) =>
    commitWidth(setWidth, event.currentTarget.valueAsNumber);
  return change;
}

export function SidebarWidthSetting() {
  const compact = useMediaQuery(compactQuery);
  const { width, setWidth } = useSidebarWidth();
  const maxWidth = useSyncExternalStore(subscribeToViewport, maximum, () => defaultWidth);
  const change = useWidthChange(setWidth);
  if (compact) return null;
  return (
    <>
      <SectionHeading>表示</SectionHeading>
      <label className={styles.widthControl}>
        <span>サイドバーの幅（{width}px）</span>
        <input
          type="range"
          aria-label="サイドバーの幅"
          min={minimum}
          max={maxWidth}
          value={width}
          onChange={change}
        />
      </label>
    </>
  );
}

function useResizeEvents({ width, setWidth, setPreviewWidth }: ResizeProps) {
  const drag = useRef<{ start: number; width: number; current: number } | null>(null);
  useEffect(
    () => () => {
      if (drag.current) setPreviewWidth(null);
    },
    [setPreviewWidth],
  );
  const commit = (next: number) => commitWidth(setWidth, next);
  const onPointerDown: ComponentProps<"hr">["onPointerDown"] = (event) => {
    if (event.button !== 0 || !event.isPrimary) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    drag.current = { start: event.clientX, width, current: width };
    event.preventDefault();
    event.currentTarget.focus();
  };
  const onPointerMove: ComponentProps<"hr">["onPointerMove"] = (event) => {
    if (!drag.current || !event.currentTarget.hasPointerCapture(event.pointerId)) return;
    const next = clamp(drag.current.width + event.clientX - drag.current.start);
    drag.current.current = next;
    setPreviewWidth(next);
  };
  const onLostPointerCapture = () => {
    if (!drag.current) return;
    const { width: original, current } = drag.current;
    drag.current = null;
    setPreviewWidth(null);
    if (current !== original) commit(current);
  };
  const onPointerCancel = () => {
    drag.current = null;
    setPreviewWidth(null);
  };
  const onKeyDown: ComponentProps<"hr">["onKeyDown"] = (event) => {
    const widths: Partial<Record<string, number>> = {
      ArrowLeft: width - 16,
      ArrowRight: width + 16,
      Home: minimum,
      End: maximum(),
    };
    const next = widths[event.key];
    if (next === undefined) return;
    event.preventDefault();
    const clamped = clamp(next);
    if (clamped !== width) commit(clamped);
  };
  return { onPointerDown, onPointerMove, onLostPointerCapture, onPointerCancel, onKeyDown };
}

export function SidebarResize(props: ResizeProps) {
  const events = useResizeEvents(props);
  return (
    <Separator
      {...events}
      className={styles.handle}
      orientation="vertical"
      aria-controls="workspace-sidebar"
      aria-label="サイドバーの幅を変更"
      aria-valuemin={minimum}
      aria-valuemax={typeof window === "undefined" ? defaultWidth : maximum()}
      aria-valuenow={props.width}
      tabIndex={0}
    />
  );
}

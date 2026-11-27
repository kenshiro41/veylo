import { type ComponentProps, useRef, useState, useSyncExternalStore } from "react";
import styles from "@/ui/sidebar-resize.module.css";

const storageKey = "veylo-sidebar-width";
const minimum = 200;
const defaultWidth = 272;
const maximum = () => Math.max(minimum, Math.floor(window.innerWidth * 0.45));
const clamp = (width: number) => Math.min(maximum(), Math.max(minimum, width));

function initialWidth() {
  if (typeof window === "undefined") return defaultWidth;
  const saved = Number(localStorage.getItem(storageKey));
  return Number.isFinite(saved) && saved >= minimum ? saved : defaultWidth;
}

function subscribeToViewport(onChange: () => void) {
  window.addEventListener("resize", onChange);
  return () => window.removeEventListener("resize", onChange);
}

export function useSidebarWidth() {
  const [preferredWidth, setWidth] = useState(initialWidth);
  const maxWidth = useSyncExternalStore(subscribeToViewport, maximum, () => defaultWidth);
  return { width: Math.min(preferredWidth, maxWidth), setWidth };
}

type ResizeProps = {
  width: number;
  setWidth: (width: number) => void;
};

function useResizeEvents({ width, setWidth }: ResizeProps) {
  const drag = useRef<{ start: number; width: number; current: number } | null>(null);
  const commit = (next: number) => {
    setWidth(next);
    localStorage.setItem(storageKey, String(next));
  };
  const onPointerDown: ComponentProps<"div">["onPointerDown"] = (event) => {
    if (event.button !== 0 || !event.isPrimary) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    drag.current = { start: event.clientX, width, current: width };
    event.preventDefault();
    event.currentTarget.focus();
  };
  const onPointerMove: ComponentProps<"div">["onPointerMove"] = (event) => {
    if (!drag.current || !event.currentTarget.hasPointerCapture(event.pointerId)) return;
    const next = clamp(drag.current.width + event.clientX - drag.current.start);
    drag.current.current = next;
    setWidth(next);
  };
  const onLostPointerCapture = () => {
    if (!drag.current) return;
    commit(drag.current.current);
    drag.current = null;
  };
  const onKeyDown: ComponentProps<"div">["onKeyDown"] = (event) => {
    const widths: Partial<Record<string, number>> = {
      ArrowLeft: width - 16,
      ArrowRight: width + 16,
      Home: minimum,
      End: maximum(),
    };
    const next = widths[event.key];
    if (next === undefined) return;
    event.preventDefault();
    commit(clamp(next));
  };
  return { onPointerDown, onPointerMove, onLostPointerCapture, onKeyDown };
}

export function SidebarResize(props: ResizeProps) {
  const events = useResizeEvents(props);
  return (
    <div
      {...events}
      className={styles.handle}
      role="separator"
      aria-orientation="vertical"
      aria-controls="workspace-sidebar"
      aria-label="サイドバーの幅を変更"
      aria-valuemin={minimum}
      aria-valuemax={typeof window === "undefined" ? defaultWidth : maximum()}
      aria-valuenow={props.width}
      tabIndex={0}
    />
  );
}

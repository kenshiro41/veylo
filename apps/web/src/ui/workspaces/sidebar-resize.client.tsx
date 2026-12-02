import { Popover, PopoverDisclosure, PopoverProvider, Separator } from "@ariakit/react";
import { type ComponentProps, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { IconButton } from "@/ui/primitives/icon-button.client";
import styles from "@/ui/workspaces/sidebar-resize.module.css";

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
  const [previewWidth, setPreviewWidth] = useState<number | null>(null);
  const maxWidth = useSyncExternalStore(subscribeToViewport, maximum, () => defaultWidth);
  return { width: Math.min(previewWidth ?? preferredWidth, maxWidth), setWidth, setPreviewWidth };
}

type ResizeProps = {
  width: number;
  setWidth: (width: number) => void;
  setPreviewWidth: (width: number | null) => void;
};

function commitWidth(setWidth: ResizeProps["setWidth"], next: number) {
  const value = clamp(next);
  setWidth(value);
  localStorage.setItem(storageKey, String(value));
}

function useWidthChange(setWidth: ResizeProps["setWidth"]) {
  const change: ComponentProps<"input">["onChange"] = (event) =>
    commitWidth(setWidth, event.currentTarget.valueAsNumber);
  return change;
}

export function SidebarWidthControl({
  width,
  setWidth,
  compact,
}: Pick<ResizeProps, "width" | "setWidth"> & { compact: boolean }) {
  const change = useWidthChange(setWidth);
  if (compact) return null;
  return (
    <PopoverProvider placement="top-start">
      <PopoverDisclosure
        render={<IconButton name="settings" size="row" label="サイドバー幅を調整" />}
      />
      <Popover
        aria-label="サイドバー幅を調整"
        className={styles.widthPopup}
        portal={false}
        fixed
        gutter={4}
        unmountOnHide
      >
        <label className={styles.widthControl}>
          サイドバーの幅
          <input type="range" min={minimum} max={maximum()} value={width} onChange={change} />
          <span>{width}px</span>
        </label>
      </Popover>
    </PopoverProvider>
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

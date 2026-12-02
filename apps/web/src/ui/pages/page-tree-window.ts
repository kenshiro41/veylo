import {
  type CSSProperties,
  type Dispatch,
  type RefObject,
  type SetStateAction,
  useEffect,
  useRef,
  useState,
} from "react";

export const VIRTUALIZE_THRESHOLD = 100;
const OVERSCAN = 15;
const WINDOW_STEP = 5;
const DEFAULT_ROW_PITCH = 31;
const INITIAL_WINDOW_COUNT = 60;

type WindowState = {
  start: number;
  count: number;
  pitch: number;
  filterKey: string;
};

type PageTreeWindow = {
  start: number;
  end: number;
  style: CSSProperties | undefined;
};

function findScrollContainer(element: HTMLElement | null): HTMLElement | null {
  let current = element?.parentElement ?? null;
  while (current) {
    const overflowY = getComputedStyle(current).overflowY;
    if (overflowY === "auto" || overflowY === "scroll") return current;
    current = current.parentElement;
  }
  return null;
}

function measureRowPitch(listEl: HTMLElement, fallback: number): number {
  const first = listEl.firstElementChild;
  if (!(first instanceof HTMLElement)) return fallback;
  const height = first.getBoundingClientRect().height;
  if (!(height > 0)) return fallback;
  const gap = parseFloat(getComputedStyle(listEl).rowGap || "0");
  return height + (Number.isFinite(gap) ? gap : 0);
}

function computeNextWindow(
  listEl: HTMLElement,
  scrollEl: HTMLElement,
  previous: WindowState,
  filterKey: string,
): WindowState {
  const pitch = measureRowPitch(listEl, previous.pitch);
  const scrollRect = scrollEl.getBoundingClientRect();
  const listRect = listEl.getBoundingClientRect();
  const visibleTop = Math.max(0, scrollRect.top - listRect.top);
  const visibleBottom = Math.max(visibleTop, scrollRect.top + scrollEl.clientHeight - listRect.top);
  const firstVisible = Math.floor(visibleTop / pitch);
  const lastVisible = Math.ceil(visibleBottom / pitch);
  const rawStart = Math.max(0, firstVisible - OVERSCAN);
  const start = Math.floor(rawStart / WINDOW_STEP) * WINDOW_STEP;
  const count = Math.max(
    INITIAL_WINDOW_COUNT,
    lastVisible - firstVisible + OVERSCAN * 2 + WINDOW_STEP,
  );
  if (
    start === previous.start &&
    count === previous.count &&
    Math.abs(pitch - previous.pitch) < 0.5 &&
    previous.filterKey === filterKey
  ) {
    return previous;
  }
  return { start, count, pitch, filterKey };
}

function scrollSelectedIntoView(
  listEl: HTMLElement,
  scrollEl: HTMLElement,
  selectedIndex: number,
  pitch: number,
): boolean {
  if (selectedIndex < 0 || scrollEl.clientHeight <= 0) return false;
  const listOffset =
    listEl.getBoundingClientRect().top - scrollEl.getBoundingClientRect().top + scrollEl.scrollTop;
  const rowTop = listOffset + selectedIndex * pitch;
  const rowBottom = rowTop + pitch;
  const viewTop = scrollEl.scrollTop;
  const viewBottom = viewTop + scrollEl.clientHeight;
  if (rowTop < viewTop) {
    scrollEl.scrollTop = Math.max(0, rowTop - pitch);
    return true;
  }
  if (rowBottom > viewBottom) {
    scrollEl.scrollTop = Math.max(0, rowBottom - scrollEl.clientHeight + pitch);
    return true;
  }
  return false;
}

function useWindowScrollSync(
  listRef: RefObject<HTMLDivElement | null>,
  virtualized: boolean,
  filterKey: string,
  setWindowState: Dispatch<SetStateAction<WindowState>>,
): void {
  useEffect(() => {
    const listEl = listRef.current;
    const scrollEl = findScrollContainer(listEl);
    if (!virtualized || !listEl || !scrollEl) return;

    let frame = 0;
    const scheduleSync = () => {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        const currentList = listRef.current;
        const currentScroll = findScrollContainer(currentList);
        if (!currentList || !currentScroll) return;
        setWindowState((previous) =>
          computeNextWindow(currentList, currentScroll, previous, filterKey),
        );
      });
    };

    scheduleSync();
    scrollEl.addEventListener("scroll", scheduleSync, { passive: true });
    window.addEventListener("resize", scheduleSync);
    const resizeObserver =
      typeof ResizeObserver !== "undefined" ? new ResizeObserver(scheduleSync) : undefined;
    resizeObserver?.observe(scrollEl);
    return () => {
      if (frame) cancelAnimationFrame(frame);
      scrollEl.removeEventListener("scroll", scheduleSync);
      window.removeEventListener("resize", scheduleSync);
      resizeObserver?.disconnect();
    };
  }, [listRef, virtualized, filterKey, setWindowState]);
}

function useSelectionScrollSync(
  listRef: RefObject<HTMLDivElement | null>,
  params: { virtualized: boolean; selectedIndex: number; pitch: number; filterKey: string },
  setWindowState: Dispatch<SetStateAction<WindowState>>,
): void {
  const { virtualized, selectedIndex, pitch, filterKey } = params;
  const lastSelectedRef = useRef<number>(-1);

  useEffect(() => {
    if (!virtualized) {
      lastSelectedRef.current = selectedIndex;
      return;
    }
    if (selectedIndex < 0 || selectedIndex === lastSelectedRef.current) return;
    lastSelectedRef.current = selectedIndex;
    const listEl = listRef.current;
    const scrollEl = findScrollContainer(listEl);
    if (!listEl || !scrollEl) return;
    if (!scrollSelectedIntoView(listEl, scrollEl, selectedIndex, pitch)) return;
    const frame = requestAnimationFrame(() => {
      const currentList = listRef.current;
      const currentScroll = findScrollContainer(currentList);
      if (!currentList || !currentScroll) return;
      setWindowState((previous) =>
        computeNextWindow(currentList, currentScroll, previous, filterKey),
      );
    });
    return () => cancelAnimationFrame(frame);
  }, [listRef, virtualized, selectedIndex, pitch, filterKey, setWindowState]);
}

export function usePageTreeWindow(
  listRef: RefObject<HTMLDivElement | null>,
  {
    totalCount,
    selectedIndex,
    filterKey,
  }: {
    totalCount: number;
    selectedIndex: number;
    filterKey: string;
  },
): PageTreeWindow {
  const virtualized = totalCount > VIRTUALIZE_THRESHOLD;
  const [windowState, setWindowState] = useState<WindowState>({
    start: 0,
    count: INITIAL_WINDOW_COUNT,
    pitch: DEFAULT_ROW_PITCH,
    filterKey,
  });

  useWindowScrollSync(listRef, virtualized, filterKey, setWindowState);

  useEffect(() => {
    const scrollEl = findScrollContainer(listRef.current);
    if (scrollEl && windowState.filterKey !== filterKey && scrollEl.scrollTop > 0) {
      scrollEl.scrollTop = 0;
    }
  }, [listRef, filterKey, windowState.filterKey]);

  useSelectionScrollSync(
    listRef,
    { virtualized, selectedIndex, pitch: windowState.pitch, filterKey },
    setWindowState,
  );

  if (!virtualized) {
    return { start: 0, end: totalCount, style: undefined };
  }

  const baseStart = windowState.filterKey !== filterKey ? 0 : windowState.start;
  const maxStart = Math.max(0, totalCount - windowState.count);
  const start = Math.min(baseStart, maxStart);
  const end = Math.min(totalCount, start + windowState.count);
  const paddingTop = start * windowState.pitch;
  const paddingBottom = Math.max(0, (totalCount - end) * windowState.pitch);
  const style: CSSProperties = {
    paddingTop: `${paddingTop}px`,
    paddingBottom: `${paddingBottom}px`,
  };
  return { start, end, style };
}

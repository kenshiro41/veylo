import { Popover, PopoverDisclosure, PopoverDismiss, PopoverProvider } from "@ariakit/react";
import {
  type ComponentProps,
  type Ref,
  type RefObject,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { useVault } from "@/application/vault.client";
import { Icon } from "@/ui/primitives/icon";
import { type Item } from "@veylo/core";
import { type Crumb, createPagePathSelector } from "./page-breadcrumbs-path";
import styles from "./page-breadcrumbs.module.css";

type Layout = { start: number; root: boolean };
type Navigate = ComponentProps<"button">["onClick"];
type FocusTarget = RefObject<HTMLElement | null>;

// Each parent width includes its trailing separator. Keep the current page even when it must truncate.
function fitPath(widths: number[], overflowWidth: number, available: number): Layout {
  if (widths.reduce((total, width) => total + width, 0) <= available)
    return { start: 0, root: false };
  let start = widths.length - 1;
  let used = widths[start] + overflowWidth;
  const root = start > 1 && used + widths[0] <= available;
  if (root) used += widths[0];
  const first = root ? 2 : 1;
  while (start > first && used + widths[start - 1] <= available) {
    used += widths[--start];
  }
  return { start, root };
}

function usePathLayout(path: Crumb[]) {
  const nav = useRef<HTMLElement>(null);
  const measure = useRef<HTMLOListElement>(null);
  const [layout, setLayout] = useState<Layout | null>(null);
  useLayoutEffect(() => {
    const container = nav.current;
    const row = measure.current;
    if (!container || !row || path.length < 2) return;
    const observer = new ResizeObserver(() => {
      const widths = Array.from(row.children, (child) => child.getBoundingClientRect().width);
      const next = fitPath(widths.slice(0, -1), widths.at(-1) ?? 0, container.clientWidth);
      setLayout((previous) =>
        previous?.start === next.start && previous.root === next.root ? previous : next,
      );
    });
    observer.observe(container);
    observer.observe(row);
    return () => observer.disconnect();
  }, [path]);
  const last = Math.max(0, path.length - 1);
  const start = Math.min(layout?.start ?? last, last);
  return { nav, measure, start, root: start > 1 && Boolean(layout?.root) };
}

function Separator() {
  return (
    <span className={styles.separator} aria-hidden="true">
      <Icon name="chevron" size={13} />
    </span>
  );
}

function PathMeasurement({ path, measure }: { path: Crumb[]; measure: Ref<HTMLOListElement> }) {
  return (
    <div className={styles.measurement} aria-hidden="true" inert>
      <ol className={styles.measureList} ref={measure}>
        {path.map((page, i) => (
          <li className={styles.segment} key={page.id}>
            <span className={i === path.length - 1 ? styles.current : styles.parent}>
              {page.title}
            </span>
            {i < path.length - 1 && <Separator />}
          </li>
        ))}
        <li className={styles.segment}>
          <span className={styles.overflow}>…</span>
          <Separator />
        </li>
      </ol>
    </div>
  );
}

// A focused ancestor may disappear because of navigation, synchronization or resizing.
function useFocusOnRemoval<T extends HTMLElement>(fallback: FocusTarget) {
  const ref = useRef<T>(null);
  useLayoutEffect(() => {
    const element = ref.current;
    return () => {
      if (element?.contains(document.activeElement))
        fallback.current?.focus({ preventScroll: true });
    };
  }, [fallback]);
  return ref;
}

function ParentCrumb({
  page,
  navigate,
  fallback,
}: {
  page: Crumb;
  navigate: Navigate;
  fallback: FocusTarget;
}) {
  const ref = useFocusOnRemoval<HTMLLIElement>(fallback);
  return (
    <li className={styles.segment} ref={ref}>
      <button type="button" className={styles.parent} value={page.id} onClick={navigate}>
        {page.title}
      </button>
      <Separator />
    </li>
  );
}

function PopupParent({
  page,
  navigate,
  disclosure,
}: {
  page: Crumb;
  navigate: Navigate;
  disclosure: FocusTarget;
}) {
  const ref = useFocusOnRemoval<HTMLButtonElement>(disclosure);
  return (
    <PopoverDismiss ref={ref} className={styles.popupPage} value={page.id} onClick={navigate}>
      {page.title}
    </PopoverDismiss>
  );
}

function OverflowCrumb({
  path,
  navigate,
  fallback,
}: {
  path: Crumb[];
  navigate: Navigate;
  fallback: FocusTarget;
}) {
  const ref = useFocusOnRemoval<HTMLLIElement>(fallback);
  const disclosure = useRef<HTMLButtonElement>(null);
  return (
    <li className={styles.segment} ref={ref}>
      <PopoverProvider placement="bottom-start">
        <PopoverDisclosure
          ref={disclosure}
          className={styles.overflow}
          aria-label="ページ階層をすべて表示"
        >
          …
        </PopoverDisclosure>
        <Popover
          aria-label="ページ階層"
          portal={false}
          fixed
          gutter={4}
          unmountOnHide
          className={styles.popup}
        >
          <ol className={styles.popupList}>
            {path.map((page, i) => (
              <li key={page.id}>
                {i === path.length - 1 ? (
                  <span className={styles.popupCurrent} aria-current="page">
                    {page.title}
                  </span>
                ) : (
                  <PopupParent page={page} navigate={navigate} disclosure={disclosure} />
                )}
              </li>
            ))}
          </ol>
        </Popover>
      </PopoverProvider>
      <Separator />
    </li>
  );
}

function useBreadcrumbs(choose: (item: Item) => void) {
  const [selectPath] = useState(createPagePathSelector);
  const path = useVault(selectPath);
  const layout = usePathLayout(path);
  const currentPage = useRef<HTMLSpanElement>(null);
  const navigate: Navigate = (event) => {
    const id = event.currentTarget.value;
    const item = useVault.getState().items.find((page) => page.id === id);
    if (!item) return;
    // The current-page element survives selection; focus it before removing the activated button.
    if (event.detail === 0) currentPage.current?.focus({ preventScroll: true });
    choose(item);
  };
  return { path, ...layout, navigate, currentPage };
}

export function PageBreadcrumbs({ choose }: { choose: (item: Item) => void }) {
  const { path, nav, measure, start, root, navigate, currentPage } = useBreadcrumbs(choose);
  const current = path.at(-1);
  return (
    <nav className={styles.nav} aria-label="パンくずリスト" ref={nav}>
      <ol className={styles.list}>
        {path.slice(0, -1).map((page, i) => {
          if (start > 0 && i === (root ? 1 : 0))
            return (
              <OverflowCrumb
                key="overflow"
                path={path}
                navigate={navigate}
                fallback={currentPage}
              />
            );
          if (i < start && !(root && i === 0)) return null;
          return (
            <ParentCrumb key={page.id} page={page} navigate={navigate} fallback={currentPage} />
          );
        })}
        <li className={styles.currentSegment}>
          <span
            className={styles.current}
            aria-current={current ? "page" : undefined}
            ref={currentPage}
            tabIndex={-1}
            title={current?.title}
          >
            {current?.title ?? "ワークスペース"}
          </span>
        </li>
      </ol>
      {path.length > 1 && <PathMeasurement path={path} measure={measure} />}
    </nav>
  );
}

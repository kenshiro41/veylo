import { Popover, PopoverDisclosure, PopoverDismiss, PopoverProvider } from "@ariakit/react";
import { type ComponentProps, type Ref, useLayoutEffect, useRef, useState } from "react";
import { useVault } from "@/application/vault.client";
import { Icon } from "@/ui/primitives/icon";
import { type Item } from "@veylo/core";
import styles from "./page-breadcrumbs.module.css";

type Crumb = Pick<Item, "id" | "title">;
type Layout = { start: number; root: boolean };
type Navigate = ComponentProps<"button">["onClick"];

function selectPath(state: ReturnType<typeof useVault.getState>): Crumb[] {
  const pages = new Map(state.items.map((item) => [item.id, item]));
  const path: Crumb[] = [];
  const visited = new Set<string>();
  let item = state.selected ? pages.get(state.selected) : undefined;
  while (item && !visited.has(item.id)) {
    visited.add(item.id);
    path.push({ id: item.id, title: item.title || "無題" });
    item = item.parentId ? pages.get(item.parentId) : undefined;
  }
  return path.toReversed();
}

function samePath(a: Crumb[], b: Crumb[]) {
  return (
    a.length === b.length && a.every((page, i) => page.id === b[i].id && page.title === b[i].title)
  );
}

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
  const [layout, setLayout] = useState<Layout & { path: Crumb[] } | null>(null);
  useLayoutEffect(() => {
    const container = nav.current;
    const row = measure.current;
    if (!container || !row || path.length < 2) return;
    const observer = new ResizeObserver(() => {
      const widths = Array.from(row.children, (child) => child.getBoundingClientRect().width);
      const next = fitPath(widths.slice(0, -1), widths.at(-1) ?? 0, container.clientWidth);
      setLayout((previous) =>
        previous?.path === path && previous.start === next.start && previous.root === next.root
          ? previous
          : { ...next, path },
      );
    });
    observer.observe(container);
    observer.observe(row);
    return () => observer.disconnect();
  }, [path]);
  const measured = layout?.path === path ? layout : null;
  const start = measured?.start ?? Math.max(0, path.length - 1);
  return { nav, measure, start, root: start > 1 && Boolean(measured?.root) };
}

function Separator() {
  return (
    <span className={styles.separator} aria-hidden="true">
      <Icon name="chevron" size={13} />
    </span>
  );
}

function PathMeasurement({
  path,
  measure,
}: {
  path: Crumb[];
  measure: Ref<HTMLOListElement>;
}) {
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

function ParentCrumb({ page, navigate }: { page: Crumb; navigate: Navigate }) {
  return (
    <li className={styles.segment}>
      <button type="button" className={styles.parent} value={page.id} onClick={navigate}>
        {page.title}
      </button>
      <Separator />
    </li>
  );
}

function OverflowCrumb({ path, navigate }: { path: Crumb[]; navigate: Navigate }) {
  return (
    <li className={styles.segment}>
      <PopoverProvider placement="bottom-start">
        <PopoverDisclosure className={styles.overflow} aria-label="ページ階層をすべて表示">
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
                  <PopoverDismiss className={styles.popupPage} value={page.id} onClick={navigate}>
                    {page.title}
                  </PopoverDismiss>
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
  const path = useVault(selectPath, { compare: samePath });
  const layout = usePathLayout(path);
  const navigate: Navigate = (event) => {
    const id = event.currentTarget.value;
    const item = useVault.getState().items.find((page) => page.id === id);
    if (item) choose(item);
  };
  return { path, ...layout, navigate };
}

export function PageBreadcrumbs({ choose }: { choose: (item: Item) => void }) {
  const { path, nav, measure, start, root, navigate } = useBreadcrumbs(choose);
  const current = path.at(-1);
  return (
    <nav className={styles.nav} aria-label="パンくずリスト" ref={nav}>
      <ol className={styles.list}>
        {root && <ParentCrumb page={path[0]} navigate={navigate} />}
        {start > 0 && <OverflowCrumb path={path} navigate={navigate} />}
        {path.slice(start, -1).map((page) => (
          <ParentCrumb key={page.id} page={page} navigate={navigate} />
        ))}
        <li className={styles.currentSegment}>
          <span
            className={styles.current}
            aria-current={current ? "page" : undefined}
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

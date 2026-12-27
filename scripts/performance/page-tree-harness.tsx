import "@/styles.css";
import { Profiler, type ProfilerOnRenderCallback, createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { matchesPageSearch } from "@/application/pages/page-search.client";
import { runtime } from "@/application/vault-runtime.client";
import { useVault } from "@/application/vault-state.client";
import { sortedTags } from "@/ui/hooks/use-vault-selector";
import Sidebar from "@/ui/pages/sidebar.client";
import { orderedPages, type Item } from "../../packages/core/src/index";

export interface StepMetrics {
  operation: string;
  ms: number;
  reactCommits: number;
  reactActualMs: number;
  longTaskCount: number;
  longTaskMs: number;
  domNodes: number;
  pageLinks: number;
  jsHeapUsedBytes: number | null;
  searchIndexSize: number | null;
  extra?: Record<string, number | boolean | string | null>;
}

export interface TreeBenchRun {
  scale: number;
  operations: StepMetrics[];
}

declare global {
  interface Window {
    gc?: () => void;
    __veyloHeapBytes?: () => Promise<number>;
    runPageTreeBench?: (scale: number) => Promise<TreeBenchRun>;
  }
}

const TAG_POOL = Array.from({ length: 20 }, (_, index) => `topic-${index.toString().padStart(2, "0")}`);

function deterministicUuid(index: number): string {
  const hex = index.toString(16).padStart(12, "0");
  return `00000000-0000-4000-8000-${hex}`;
}

function buildSyntheticItems(count: number): {
  items: Item[];
  titleTargetIndex: number;
  bodyTargetIndex: number;
  bodyRefineIndex: number;
  tagTargetIndex: number;
  offscreenIndex: number;
} {
  const titleTargetIndex = Math.floor(count * 0.4);
  const bodyTargetIndex = Math.floor(count * 0.6);
  const bodyRefineIndex = Math.min(count - 1, bodyTargetIndex + 1);
  const tagTargetIndex = Math.floor(count * 0.75);
  const offscreenIndex = Math.floor(count * 0.8);

  const items: Item[] = [];
  for (let index = 0; index < count; index++) {
    const id = deterministicUuid(index + 1);
    const parentId =
      index === 0 || index % 5 === 0
        ? null
        : items[index - 1 - (index % 5 === 4 ? 1 : 0)]?.id ?? null;
    const tags = [TAG_POOL[index % TAG_POOL.length]];
    if (index % 3 === 0) tags.push(TAG_POOL[(index + 7) % TAG_POOL.length]);
    if (index === tagTargetIndex) tags.push("audit-needle");

    const title =
      index === titleTargetIndex
        ? "Quarterly Roadmap Alpha"
        : `Synthetic Note ${index.toString().padStart(5, "0")}`;

    const bodyToken =
      index === bodyTargetIndex
        ? " QuantumEncryptionBodyToken"
        : index === bodyRefineIndex
          ? " QuantumEncryptionBodyTokenSecondary"
          : "";

    const blocks: unknown[] = [
      {
        id: `blk-${index}-1`,
        type: "paragraph",
        content: [
          { type: "text", text: `Overview for note ${index}.`, styles: {} },
          { type: "text", text: ` Key milestone${bodyToken}`, styles: { bold: true } },
        ],
        children: [
          {
            id: `blk-${index}-2`,
            type: "bulletListItem",
            content: `Action item ${index % 17} with owner team-${index % 9}`,
          },
        ],
      },
    ];

    if (index % 5 === 0) {
      blocks.push(
        {
          id: `blk-${index}-3`,
          type: "table",
          content: {
            type: "tableContent",
            rows: [
              {
                cells: [
                  { type: "tableCell", content: `Metric ${index}` },
                  { type: "tableCell", content: `Status-${index % 4}` },
                ],
              },
            ],
          },
        },
        {
          id: `blk-${index}-4`,
          type: "file",
          props: {
            url: `veylo-file:doc-${index}`,
            name: `report-${index}.pdf`,
            caption: `Quarterly attachment ${index}`,
          },
        },
      );
    }

    items.push({
      id,
      kind: "notes",
      title,
      icon: "📄",
      tags,
      parentId,
      favorite: index % 25 === 0,
      locked: false,
      order: index,
      blocks,
    });
  }

  return {
    items,
    titleTargetIndex,
    bodyTargetIndex,
    bodyRefineIndex,
    tagTargetIndex,
    offscreenIndex,
  };
}

function nextFrame(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()));
}

async function settleRender(): Promise<void> {
  await nextFrame();
  await nextFrame();
}

async function measureHeapBytes(): Promise<number | null> {
  window.gc?.();
  await settleRender();
  if (!window.__veyloHeapBytes) return null;
  return window.__veyloHeapBytes();
}

function setReactInputValue(input: HTMLInputElement, value: string): void {
  const descriptor = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value");
  descriptor?.set?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

function measureAncestorsAll(items: Item[]): number {
  const pageById = new Map(items.map((page) => [page.id, page]));
  let totalDepth = 0;
  for (const item of items) {
    const ids = new Set<string>();
    let parent = item.parentId;
    while (parent && parent !== item.id && !ids.has(parent)) {
      const page = pageById.get(parent);
      if (!page) break;
      ids.add(parent);
      parent = page.parentId;
    }
    totalDepth += ids.size;
  }
  return totalDepth;
}

function median(values: number[]): number {
  const sorted = values.toSorted((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)] ?? 0;
}

function timeMedian(iterations: number, fn: () => unknown): number {
  const samples: number[] = [];
  for (let index = 0; index < iterations; index++) {
    const start = performance.now();
    fn();
    samples.push(performance.now() - start);
  }
  return median(samples);
}

function runMicroProfile(items: Item[]): StepMetrics {
  const orderedMs = timeMedian(5, () => orderedPages(items));
  const ancestorsMs = timeMedian(5, () => measureAncestorsAll(items));
  const searchColdMs = timeMedian(5, () => {
    let hits = 0;
    for (const item of items) {
      if (matchesPageSearch(item, "quantumencryption")) hits++;
    }
    return hits;
  });
  const searchSecondPassMs = timeMedian(5, () => {
    let hits = 0;
    for (const item of items) {
      if (matchesPageSearch(item, "quantumencryptionbodytokensecondary")) hits++;
    }
    return hits;
  });
  const sortedTagsMs = timeMedian(5, () => sortedTags(items));
  return {
    operation: "microProfile",
    ms: orderedMs + ancestorsMs + searchColdMs + sortedTagsMs,
    reactCommits: 0,
    reactActualMs: 0,
    longTaskCount: 0,
    longTaskMs: 0,
    domNodes: 0,
    pageLinks: 0,
    jsHeapUsedBytes: null,
    searchIndexSize: null,
    extra: {
      orderedMs,
      ancestorsMs,
      searchColdMs,
      searchSecondPassMs,
      sortedTagsMs,
    },
  };
}

function currentSearchIndexSize(): number | null {
  const candidate = (runtime as { pageSearchIndex?: { size: number } }).pageSearchIndex;
  return typeof candidate?.size === "number" ? candidate.size : null;
}

async function runPageTreeBench(scale: number): Promise<TreeBenchRun> {
  const { items, titleTargetIndex, bodyTargetIndex, bodyRefineIndex, tagTargetIndex, offscreenIndex } =
    buildSyntheticItems(scale);
  const operations: StepMetrics[] = [runMicroProfile(items)];

  const longTasks: { start: number; duration: number }[] = [];
  const observer = new PerformanceObserver((list) => {
    for (const entry of list.getEntries()) {
      longTasks.push({ start: entry.startTime, duration: entry.duration });
    }
  });
  observer.observe({ type: "longtask", buffered: false });

  let commits = 0;
  let actualMs = 0;
  const onRender: ProfilerOnRenderCallback = (_id, _phase, actualDuration) => {
    commits++;
    actualMs += actualDuration;
  };

  const container = document.createElement("div");
  container.className = "app";
  container.style.cssText =
    "width:272px;height:900px;display:flex;flex-direction:column;overflow:hidden;background:var(--sidebar)";
  document.body.appendChild(container);
  const root: Root = createRoot(container);

  const measureStep = async (
    operation: string,
    fn: () => Promise<Record<string, number | boolean | string | null> | void> | Record<string, number | boolean | string | null> | void,
    withHeap = false,
  ) => {
    commits = 0;
    actualMs = 0;
    const taskStartIndex = longTasks.length;
    const start = performance.now();
    const extra = (await fn()) ?? undefined;
    await settleRender();
    const ms = performance.now() - start;
    const newTasks = longTasks.slice(taskStartIndex);
    const nav = container.querySelector('nav[aria-label="ページ一覧"]');
    const domNodes = nav ? nav.querySelectorAll("*").length : 0;
    const pageLinks = nav ? nav.querySelectorAll('[data-testid="page-link"]').length : 0;
    const jsHeapUsedBytes = withHeap ? await measureHeapBytes() : null;
    operations.push({
      operation,
      ms,
      reactCommits: commits,
      reactActualMs: actualMs,
      longTaskCount: newTasks.length,
      longTaskMs: newTasks.reduce((sum, entry) => sum + entry.duration, 0),
      domNodes,
      pageLinks,
      jsHeapUsedBytes,
      searchIndexSize: currentSearchIndexSize(),
      extra,
    });
  };

  try {
    useVault.reset({
      phase: "open",
      items,
      selected: items[0].id,
      workspaces: [{ id: "ws-perf", ownerId: "user-perf", name: "Perf", metadata: null }],
      workspaceId: "ws-perf",
    });

    await measureStep(
      "initialMount",
      () => {
        flushSync(() => {
          root.render(
            createElement(
              Profiler,
              { id: "sidebar", onRender },
              createElement(
                Sidebar,
                {
                  choose: (item) => useVault.setState({ selected: item.id }),
                  panel: () => {},
                  dark: false,
                  toggleDark: () => {},
                  children: null,
                },
              ),
            ),
          );
        });
      },
      true,
    );

    if (!container.querySelector('[data-testid="sidebar-search"] input')) {
      const searchToggle = container.querySelector<HTMLButtonElement>('[aria-label="検索"]');
      if (searchToggle) flushSync(() => searchToggle.click());
    }
    const searchInput = container.querySelector<HTMLInputElement>(
      '[data-testid="sidebar-search"] input',
    );
    if (!searchInput) throw new Error("Missing sidebar search input");

    const expectResultCount = (expected: number, expectedTitle?: string) => {
      const links = container.querySelectorAll('[data-testid="page-link"]');
      if (links.length !== expected) {
        throw new Error(`Expected ${expected} search results, got ${links.length}`);
      }
      if (expectedTitle && !links[0]?.textContent?.includes(expectedTitle)) {
        throw new Error(`Expected result title ${expectedTitle}, got ${links[0]?.textContent}`);
      }
    };

    await measureStep("searchTitle", () => {
      setReactInputValue(searchInput, "Quarterly Roadmap");
    });
    expectResultCount(1, items[titleTargetIndex].title);

    await measureStep("searchBodyCold", () => {
      setReactInputValue(searchInput, "QuantumEncryption");
    });
    expectResultCount(2);

    await measureStep("searchBodyRefine", () => {
      setReactInputValue(searchInput, "QuantumEncryptionBodyTokenSecondary");
    });
    expectResultCount(1, items[bodyRefineIndex].title);

    await measureStep("searchTag", () => {
      setReactInputValue(searchInput, "audit-needle");
    });
    expectResultCount(1, items[tagTargetIndex].title);

    await measureStep("searchNoMatch", () => {
      setReactInputValue(searchInput, "definitely-not-present-xyz");
    });
    expectResultCount(0);
    const statusText = container.querySelector('[aria-label="ページ検索結果"]')?.textContent ?? "";
    if (!statusText.includes("見つかりませんでした")) {
      throw new Error(`Expected empty search notice, got: ${statusText}`);
    }

    await measureStep(
      "searchClear",
      () => {
        setReactInputValue(searchInput, "");
      },
      true,
    );

    await measureStep("selectVisiblePage", () => {
      const links = container.querySelectorAll<HTMLButtonElement>('[data-testid="page-link"]');
      const target = links[Math.min(5, links.length - 1)];
      if (!target) throw new Error("Missing visible page link");
      target.click();
      const first = container.querySelectorAll<HTMLButtonElement>('[data-testid="page-link"]')[0];
      first?.click();
    });

    await measureStep("selectOffscreenPage", () => {
      flushSync(() => {
        useVault.setState({ selected: items[offscreenIndex].id });
      });
      return undefined;
    });
    const activeLink = container.querySelector<HTMLButtonElement>('[aria-current="page"]');
    const scrollEl = container.querySelector<HTMLElement>('[data-testid="sidebar-scroll"]');
    if (!activeLink || activeLink.value !== items[offscreenIndex].id) {
      throw new Error("Offscreen selection did not render active page link");
    }
    if (scrollEl) {
      const scrollRect = scrollEl.getBoundingClientRect();
      const linkRect = activeLink.getBoundingClientRect();
      const inViewport =
        linkRect.bottom > scrollRect.top && linkRect.top < scrollRect.bottom;
      operations[operations.length - 1].extra = { inViewport };
    }

    // Reset selection to top before scroll benchmark
    flushSync(() => {
      useVault.setState({ selected: items[0].id });
    });
    await settleRender();
    if (scrollEl) scrollEl.scrollTop = 0;
    await settleRender();

    await measureStep("scrollList", async () => {
      if (!scrollEl) throw new Error("Missing sidebar scroll container");
      const maxScroll = Math.max(0, scrollEl.scrollHeight - scrollEl.clientHeight);
      const stepSamples: number[] = [];
      let maxDomNodes = 0;
      let maxPageLinks = 0;
      const ratios = [0.1, 0.25, 0.4, 0.55, 0.7, 0.85, 0.95, 0.5, 0.2, 0];
      for (const ratio of ratios) {
        const stepStart = performance.now();
        scrollEl.scrollTop = Math.round(maxScroll * ratio);
        await settleRender();
        stepSamples.push(performance.now() - stepStart);
        const nav = container.querySelector('nav[aria-label="ページ一覧"]');
        if (nav) {
          maxDomNodes = Math.max(maxDomNodes, nav.querySelectorAll("*").length);
          maxPageLinks = Math.max(
            maxPageLinks,
            nav.querySelectorAll('[data-testid="page-link"]').length,
          );
        }
      }
      const sorted = stepSamples.toSorted((a, b) => a - b);
      const p50StepMs = sorted[Math.floor(sorted.length * 0.5)] ?? 0;
      const p95StepMs = sorted[Math.ceil(sorted.length * 0.95) - 1] ?? 0;
      return {
        maxScroll,
        p50StepMs,
        p95StepMs,
        maxDomNodes,
        maxPageLinks,
        bodyTargetRenderedCheck: items[bodyTargetIndex].id.length > 0,
      };
    });

    await measureStep(
      "lockCleanup",
      () => {
        flushSync(() => {
          useVault.setState({
            phase: "locked",
            items: [],
            selected: null,
            workspaces: [],
            workspaceId: null,
          });
        });
        flushSync(() => root.unmount());
      },
      true,
    );
  } finally {
    observer.disconnect();
    root.unmount();
    container.remove();
    useVault.reset();
  }

  return { scale, operations };
}

window.runPageTreeBench = runPageTreeBench;

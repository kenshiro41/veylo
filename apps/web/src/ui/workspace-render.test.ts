import { createElement, Profiler, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { flushSync } from "react-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createItem, type Item } from "@veylo/core";
import { Selector } from "@astryxdesign/core/Selector";
import type * as Selectors from "@astryxdesign/core/Selector";
import { useVault } from "../application/vault.client";
import Workspace from "./workspace.client";

vi.mock("@astryxdesign/core/Selector", async (importOriginal) => {
  const original = await importOriginal<typeof Selectors>();
  return {
    ...original,
    Selector: vi.fn((props: ComponentProps<typeof original.Selector>) =>
      createElement(original.Selector, props),
    ),
  };
});
vi.mock("./document.client", () => ({
  default: ({ item }: { item: Item | undefined }) => createElement("article", null, item?.title),
}));

let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  useVault.setState(useVault.getInitialState(), true);
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  flushSync(() => root.unmount());
  container.remove();
  useVault.setState(useVault.getInitialState(), true);
  vi.clearAllMocks();
});

function mountWorkspace() {
  const items = Array.from({ length: 100 }, (_, i) => ({ ...createItem(), title: `Page ${i}` }));
  useVault.setState({ phase: "open", items, selected: items[0].id });
  const durations: number[] = [];
  flushSync(() =>
    root.render(
      createElement(
        Profiler,
        {
          id: "workspace",
          onRender: (_id, phase, duration) => {
            if (phase !== "mount") durations.push(duration);
          },
        },
        createElement(Workspace, { dark: false, toggleDark: () => {}, panel: () => {} }),
      ),
    ),
  );
  for (const item of items.slice(1, 4)) flushSync(() => useVault.setState({ selected: item.id }));
  vi.mocked(Selector).mockClear();
  durations.length = 0;
  return { items, durations };
}

it("updates page selection without rendering the workspace selector again", () => {
  const { items, durations } = mountWorkspace();
  for (const item of items.slice(10, 20)) flushSync(() => useVault.setState({ selected: item.id }));
  const selectorRenders = vi.mocked(Selector).mock.calls.length;
  console.info(
    JSON.stringify({
      selectionUpdates: 10,
      selectorRenders,
      commits: durations.length,
      medianRenderMs: durations.toSorted((a, b) => a - b)[Math.floor(durations.length / 2)],
    }),
  );
  expect(container.querySelector("article")?.textContent).toBe("Page 19");
  expect(container.querySelector('[aria-current="page"]')?.textContent).toContain("Page 19");
  expect(selectorRenders).toBe(0);
});

it("keeps the workspace selector subscribed to workspace changes", () => {
  mountWorkspace();
  const id = crypto.randomUUID();
  flushSync(() =>
    useVault.setState({
      workspaceId: id,
      workspaces: [{ id, ownerId: id, metadata: null, name: "Updated workspace" }],
    }),
  );
  expect(container.querySelector(".workspace-select")?.textContent).toContain("Updated workspace");
});

it("avoids repeated drop indicator renders while preserving placement changes", async () => {
  const { durations } = mountWorkspace();
  const links = container.querySelectorAll<HTMLButtonElement>(".page-link");
  const target = links[1];
  const transfer = new DataTransfer();
  flushSync(() =>
    links[0].dispatchEvent(new DragEvent("dragstart", { bubbles: true, dataTransfer: transfer })),
  );
  expect(links[0].dataset.dragging).toBe("true");
  await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  durations.length = 0;
  const hover = async (clientY: number) => {
    target.dispatchEvent(
      new DragEvent("dragover", {
        bubbles: true,
        cancelable: true,
        dataTransfer: transfer,
        clientY,
      }),
    );
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  };
  for (let i = 0; i < 10; i++) await hover(target.getBoundingClientRect().top);
  console.info(
    JSON.stringify({
      dragOverEvents: 10,
      commits: durations.length,
      totalRenderMs: durations.reduce((sum, value) => sum + value, 0),
    }),
  );
  expect(target.dataset.drop).toBe("before");
  expect(durations.length).toBeLessThan(10);
  const commits = durations.length;
  await hover(target.getBoundingClientRect().bottom);
  expect(target.dataset.drop).toBe("after");
  expect(durations.length).toBeGreaterThan(commits);
});

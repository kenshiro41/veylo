import { shallow } from "@tanstack/react-store";
import { createElement } from "react";
import { flushSync } from "react-dom";
import { type Root, createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it } from "vite-plus/test";
import { useVault } from "@/application/vault-state.client";
import { useVaultSelector } from "@/ui/hooks/use-vault-selector";
import { createItem } from "@veylo/core";

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  useVault.reset();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  flushSync(() => root.unmount());
  container.remove();
  useVault.reset();
});

it("preserves selector granularity with shallow comparison and custom equality in React", () => {
  let shallowRenders = 0;
  let customRenders = 0;

  function ShallowProbe() {
    shallowRenders++;
    const summary = useVault((state) => ({ phase: state.phase, selected: state.selected }), {
      compare: shallow,
    });
    return createElement(
      "div",
      { "data-testid": "shallow" },
      `${summary.phase}:${summary.selected}`,
    );
  }

  function CustomProbe() {
    customRenders++;
    const count = useVaultSelector((state) => state.items.map((item) => item.id), sameStringList);
    return createElement("div", { "data-testid": "custom" }, String(count.length));
  }

  const item = createItem();
  useVault.setState({ phase: "open", items: [item], selected: item.id });
  flushSync(() =>
    root.render(
      createElement("div", null, createElement(ShallowProbe), createElement(CustomProbe)),
    ),
  );
  expect(shallowRenders).toBe(1);
  expect(customRenders).toBe(1);

  // Unrelated state update should not re-render either probe
  flushSync(() => useVault.setState({ pending: 3, syncStatus: "同期中" }));
  expect(shallowRenders).toBe(1);
  expect(customRenders).toBe(1);

  // Updating item title keeps item IDs equal -> neither probe should re-render
  flushSync(() => useVault.setState({ items: [{ ...item, title: "Updated" }] }));
  expect(shallowRenders).toBe(1);
  expect(customRenders).toBe(1);

  // Changing selected re-renders only ShallowProbe
  flushSync(() => useVault.setState({ selected: null }));
  expect(shallowRenders).toBe(2);
  expect(customRenders).toBe(1);

  // Adding a new item re-renders only CustomProbe
  flushSync(() => useVault.setState({ items: [item, createItem()] }));
  expect(shallowRenders).toBe(2);
  expect(customRenders).toBe(2);
});

function sameStringList(prev: string[], next: string[]) {
  return prev.length === next.length && prev.every((id, index) => id === next[index]);
}

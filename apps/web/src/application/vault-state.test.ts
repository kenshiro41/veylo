import { shallow } from "@tanstack/react-store";
import { createElement } from "react";
import { flushSync } from "react-dom";
import { type Root, createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { createStateStore, useVault } from "@/application/vault-state.client";
import { useVaultSelector } from "@/ui/hooks/use-vault-selector";
import { createItem } from "@veylo/core";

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
});

it("merges partial updates, supports functional updaters, replaces state, and skips identity no-ops", () => {
  const store = createStateStore<{ count: number; label: string; note?: string }>(() => ({
    count: 0,
    label: "initial",
    note: "optional",
  }));
  const listener = vi.fn();
  const unsubscribe = store.subscribe(listener);

  store.setState({ count: 1 });
  expect(store.getState()).toEqual({ count: 1, label: "initial", note: "optional" });

  store.setState((prev) => ({ count: prev.count + 2 }));
  expect(store.getState()).toEqual({ count: 3, label: "initial", note: "optional" });

  store.setState((prev) => prev);
  expect(listener).toHaveBeenCalledTimes(2);

  store.setState({ count: 0, label: "replaced" }, true);
  expect(store.getState()).toEqual({ count: 0, label: "replaced" });
  expect("note" in store.getState()).toBe(false);

  unsubscribe();
  store.setState({ count: 99 });
  expect(listener).toHaveBeenCalledTimes(3);
});

it("delivers (state, previous) transitions in order and stops after unsubscribe", () => {
  const store = createStateStore(() => ({ step: 0, mirrored: 0 }));
  const transitionsA: Array<[number, number]> = [];
  const transitionsB: Array<[number, number]> = [];

  const unsubA = store.subscribe((state, previous) => {
    transitionsA.push([previous.step, state.step]);
  });
  const unsubB = store.subscribe((state, previous) => {
    transitionsB.push([previous.step, state.step]);
  });

  store.setState({ step: 1 });
  store.setState({ step: 2, mirrored: 2 });
  unsubA();
  store.setState({ step: 3 });

  expect(transitionsA).toEqual([
    [0, 1],
    [1, 2],
  ]);
  expect(transitionsB).toEqual([
    [0, 1],
    [1, 2],
    [2, 3],
  ]);
  expect(store.getState()).toEqual({ step: 3, mirrored: 2 });

  unsubB();
});

it("handles re-entrant setState inside subscribe without infinite loops or stale state", () => {
  const store = createStateStore(() => ({ step: 0, mirrored: 0 }));
  const transitionsA: Array<[number, number]> = [];
  const transitionsB: Array<[number, number]> = [];

  const unsubA = store.subscribe((state, previous) => {
    transitionsA.push([previous.step, state.step]);
    if (state.step === 1) store.setState({ step: 2, mirrored: 2 });
  });
  const unsubB = store.subscribe((state, previous) => {
    transitionsB.push([previous.mirrored, state.mirrored]);
  });

  store.setState({ step: 1 });
  expect(store.getState()).toEqual({ step: 2, mirrored: 2 });
  expect(transitionsA).toEqual([[0, 1]]);
  expect(transitionsB).toEqual([[0, 2]]);

  store.setState({ step: 3, mirrored: 3 });
  expect(transitionsA).toEqual([
    [0, 1],
    [1, 3],
  ]);
  expect(transitionsB).toEqual([
    [0, 2],
    [2, 3],
  ]);

  unsubA();
  unsubB();
});

it("returns a fresh uncachedPages Set from getInitialState so resets stay isolated", () => {
  const first = useVault.getInitialState();
  const second = useVault.getInitialState();
  expect(first.uncachedPages).not.toBe(second.uncachedPages);
  first.uncachedPages.add("page-1");
  expect(second.uncachedPages.size).toBe(0);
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
    const count = useVaultSelector(
      (state) => state.items.map((item) => item.id),
      (prev, next) => prev.length === next.length && prev.every((id, index) => id === next[index]),
    );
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

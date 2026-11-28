import { shallow } from "@tanstack/react-store";
import { createElement } from "react";
import { flushSync } from "react-dom";
import { type Root, createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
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

it("merges partial updates, supports functional updaters, resets optional fields, and skips identity no-ops", () => {
  const listener = vi.fn();
  const unsubscribe = useVault.subscribe(listener);

  useVault.setState({ pending: 1, approvalNotice: "approved" });
  expect(useVault.getState()).toMatchObject({ pending: 1, approvalNotice: "approved" });

  useVault.setState((prev) => ({ pending: prev.pending + 2 }));
  expect(useVault.getState().pending).toBe(3);

  useVault.setState((prev) => prev);
  expect(listener).toHaveBeenCalledTimes(2);

  useVault.reset({ phase: "setup" });
  expect(useVault.getState()).toMatchObject({ phase: "setup", pending: 0 });
  expect("approvalNotice" in useVault.getState()).toBe(false);

  unsubscribe();
  useVault.setState({ pending: 99 });
  expect(listener).toHaveBeenCalledTimes(3);
});

it("delivers (state, previous) transitions in strict causal order including re-entrant setState", () => {
  const transitionsA: Array<[number, number]> = [];
  const transitionsB: Array<[number, number]> = [];

  const unsubA = useVault.subscribe((state, previous) => {
    transitionsA.push([previous.pending, state.pending]);
    if (state.pending === 1) useVault.setState({ pending: 2 });
  });
  const unsubB = useVault.subscribe((state, previous) => {
    transitionsB.push([previous.pending, state.pending]);
  });

  useVault.setState({ pending: 1 });
  expect(useVault.getState().pending).toBe(2);
  expect(transitionsA).toEqual([
    [0, 1],
    [1, 2],
  ]);
  expect(transitionsB).toEqual([
    [0, 1],
    [1, 2],
  ]);

  useVault.setState({ pending: 3 });
  expect(transitionsA).toEqual([
    [0, 1],
    [1, 2],
    [2, 3],
  ]);
  expect(transitionsB).toEqual([
    [0, 1],
    [1, 2],
    [2, 3],
  ]);

  unsubA();
  unsubB();
});

it("honors unsubscription during notification and recovers cleanly if a listener throws", () => {
  const seenB: number[] = [];
  let unsubB: (() => void) | undefined;
  const unsubA = useVault.subscribe((state) => {
    if (state.pending === 1) unsubB?.();
  });
  unsubB = useVault.subscribe((state) => {
    seenB.push(state.pending);
  });

  useVault.setState({ pending: 1 });
  expect(seenB).toEqual([]);
  unsubA();

  const unsubThrowing = useVault.subscribe(() => {
    throw new Error("listener boom");
  });
  expect(() => useVault.setState({ pending: 2 })).toThrow("listener boom");
  unsubThrowing();

  const afterThrow: number[] = [];
  const unsubAfter = useVault.subscribe((state) => afterThrow.push(state.pending));
  useVault.setState({ pending: 3 });
  expect(afterThrow).toEqual([3]);
  unsubAfter();
});

it("isolates uncachedPages Set instances across reset calls", () => {
  useVault.reset();
  const firstSet = useVault.getState().uncachedPages;
  firstSet.add("page-1");

  useVault.reset();
  const secondSet = useVault.getState().uncachedPages;
  expect(secondSet).not.toBe(firstSet);
  expect(secondSet.size).toBe(0);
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

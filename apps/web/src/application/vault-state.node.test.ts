import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { useVault } from "@/application/vault-state.client";

beforeEach(() => useVault.reset());
afterEach(() => useVault.reset());

it("merges partial updates, supports functional updaters, resets optional fields, and unsubscribes cleanly", () => {
  const seen: number[] = [];
  const listener = vi.fn((state: ReturnType<typeof useVault.getState>) => {
    seen.push(state.pending);
  });
  const unsubscribe = useVault.subscribe(listener);

  useVault.setState({ pending: 1, approvalNotice: "approved" });
  expect(useVault.getState()).toMatchObject({ pending: 1, approvalNotice: "approved" });

  useVault.setState((prev) => ({ pending: prev.pending + 2 }));
  expect(useVault.getState().pending).toBe(3);

  useVault.setState((prev) => prev);
  expect(seen).toStrictEqual([1, 3]);

  useVault.reset({ phase: "setup" });
  expect(useVault.getState()).toMatchObject({ phase: "setup", pending: 0 });
  expect("approvalNotice" in useVault.getState()).toBe(false);
  expect(seen).toStrictEqual([1, 3, 0]);

  unsubscribe();
  useVault.setState({ pending: 99 });
  expect(seen).toStrictEqual([1, 3, 0]);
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

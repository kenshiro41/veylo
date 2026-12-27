import { createElement, StrictMode } from "react";
import { flushSync } from "react-dom";
import { type Root, createRoot } from "react-dom/client";
import * as v from "valibot";
import { assert, afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { useVault } from "@/application/vault.client";
import { useAsyncAction } from "@/ui/hooks/use-async-action";
import { workspaceNameSchema } from "@veylo/shared";
import { requireValue } from "../../../../../tests/fixtures/required";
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
function Form({ action, completed }: { action: () => Promise<unknown>; completed?: () => void }) {
  const { busy, message, perform } = useAsyncAction();
  return createElement(
    "form",
    {
      onSubmit: (event) => {
        event.preventDefault();
        return perform(action, "Saved", completed);
      },
    },
    createElement("button", { type: "submit", disabled: busy }, "Save"),
    message && createElement("p", { role: "status" }, message),
  );
}
const mount = (action: () => Promise<unknown>, completed?: () => void) =>
  flushSync(() =>
    root.render(createElement(StrictMode, null, createElement(Form, { action, completed }))),
  );
it("runs simultaneous submissions once and shows success only after completion", async () => {
  let release!: () => void;
  const action = vi.fn(
    () =>
      new Promise<void>((resolve) => {
        release = resolve;
      }),
  );
  mount(action);
  const form = requireValue(container.querySelector("form"));
  flushSync(() => {
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
  expect(action).toHaveBeenCalledTimes(1);
  await expect.element(page.getByRole("button", { name: "Save", exact: true })).toBeDisabled();
  expect(container.querySelector('[role="status"]')).toBeNull();
  release();
  await expect.element(page.getByRole("status")).toHaveTextContent("Saved");
  await expect.element(page.getByRole("button", { name: "Save", exact: true })).toBeEnabled();
});
it("clears a previous success and reports a failed subsequent submission", async () => {
  const action = vi
    .fn()
    .mockImplementationOnce(async () => {})
    .mockRejectedValueOnce(new Error("Failed"));
  mount(action);
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect.element(page.getByRole("status")).toHaveTextContent("Saved");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect.poll(() => useVault.getState().error).toBe("Failed");
  expect(container.querySelector('[role="status"]')).toBeNull();
});
it.for([
  { outcome: "success" as const, expectedError: "" },
  { outcome: "failure" as const, expectedError: "Old form failed" },
])(
  "suppresses completion after a closed form's $outcome while keeping failures visible",
  async ({ outcome, expectedError }) => {
    const { pending, finish } = createDeferredOutcome(outcome, new Error("Old form failed"));
    const completed = vi.fn();
    mount(() => pending, completed);
    await page.getByRole("button", { name: "Save", exact: true }).click();
    flushSync(() => root.render(null));
    mount(async () => {});
    finish();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(useVault.getState().error).toBe(expectedError);
    expect(completed).not.toHaveBeenCalled();
    expect(container.querySelector('[role="status"]')).toBeNull();
    await expect.element(page.getByRole("button", { name: "Save", exact: true })).toBeEnabled();
  },
);

it("does not display validation input in errors and preserves authored messages", async () => {
  const schema = v.pipe(v.string(), v.regex(/^allowed$/));
  const input = "confidential-input";
  const parsed = v.safeParse(schema, input);
  assert(!parsed.success, "Expected invalid data");
  expect(parsed.issues[0].message).toContain(input);

  mount(async () => v.parse(schema, input));
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect.poll(() => useVault.getState().error).toBe("入力データの形式が不正です");

  mount(async () => v.parse(workspaceNameSchema, ""));
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect.poll(() => useVault.getState().error).toBe("名前を入力してください");
});

function createDeferredOutcome(outcome: "success" | "failure", error: Error) {
  let finish!: () => void;
  const pending = new Promise<void>((resolve, reject) => {
    finish = () => (outcome === "success" ? resolve() : reject(error));
  });
  return { pending, finish };
}

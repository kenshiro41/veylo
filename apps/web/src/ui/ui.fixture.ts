import { createElement } from "react";
import { flushSync } from "react-dom";
import { type Root, createRoot } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, expect, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import {
  activeStore,
  closeAccountStore,
  lockVault,
  openAccountStore,
  openVault,
  save,
  useVault,
} from "@/application/vault.client";
import App from "@/ui/app.client";
import { BrowserRuntimeOwner } from "@/ui/browser-runtime-owner";
import { createItem } from "@veylo/core";
import { generateRecoveryKey, setupVault } from "@veylo/crypto";
import { requireValue } from "@veylo/shared";
import { deleteAllAccountStores, registerAccount } from "@veylo/storage";
import css from "@/styles.css?inline";
let stylesheet: HTMLStyleElement;
let root: Root;
export let container: HTMLDivElement;
let viewport: HTMLMetaElement;
export let initial: Awaited<ReturnType<typeof setupVault>>;
export const currentDb = () => requireValue(activeStore());
const beforeAllFixture1 = async () => {
  initial = await setupVault(generateRecoveryKey());
  initial.vakBytes.fill(0);
};
const beforeEachFixture2 = async () => {
  stylesheet = document.createElement("style");
  stylesheet.textContent = css;
  document.head.append(stylesheet);
  localStorage.clear();
  await deleteAllAccountStores();
  useVault.reset();
  vi.stubGlobal(
    "fetch",
    vi.fn().mockResolvedValue(Response.json({ error: "AUTH_REQUIRED" }, { status: 401 })),
  );
  container = document.createElement("div");
  viewport = document.createElement("meta");
  viewport.name = "viewport";
  viewport.content = "width=device-width, initial-scale=1, interactive-widget=resizes-content";
  document.head.appendChild(viewport);
  document.body.appendChild(container);
  root = createRoot(container);
};
const afterEachFixture3 = async () => {
  flushSync(() => root.unmount());
  await lockVault();
  closeAccountStore();
  await deleteAllAccountStores();
  container.remove();
  viewport.remove();
  stylesheet.remove();
  useVault.reset();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
};
export const mount = () =>
  flushSync(() => root.render(createElement(BrowserRuntimeOwner, null, createElement(App))));
export async function workspace() {
  const store = await openAccountStore(initial.bundle.id);
  registerAccount(initial.bundle.id, "local", true);
  useVault.setState({ accountId: initial.bundle.id, hasLocalVault: true });
  await store.meta.put({ key: "bundle", value: initial.bundle });
  await openVault(initial.recoveryKey);
  const a = {
    ...createItem(),
    id: "00000000-0000-4000-8000-000000000001",
    title: "Alpha",
    favorite: true,
    tags: ["work"],
  };
  const b = {
    ...createItem(a.id),
    id: "00000000-0000-4000-8000-000000000002",
    title: "Beta",
    tags: ["personal"],
  };
  await save(a);
  await save(b);
  await lockVault();
  mount();
  await expect
    .element(page.getByRole("heading", { name: "保管庫のロックを解除", exact: true }))
    .toBeVisible();
  await page.getByText("別の方法を使用", { exact: true }).click();
  await page.getByRole("button", { name: "アクセスを回復する", exact: true }).click();
  await page.getByLabelText("復旧キー", { exact: true }).fill(initial.recoveryKey);
  await page.getByRole("button", { name: "保管庫を解除", exact: true }).click();
  await expect.element(page.getByLabelText("ページタイトル")).toHaveValue("Alpha");
  return { a, b };
}
export function registerFixtureHooks() {
  beforeAll(beforeAllFixture1);
  beforeEach(beforeEachFixture2);
  afterEach(afterEachFixture3);
}

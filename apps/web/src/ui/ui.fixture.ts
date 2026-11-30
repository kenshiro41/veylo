import { createElement } from "react";
import { flushSync } from "react-dom";
import { type Root, createRoot } from "react-dom/client";
import { afterAll, afterEach, beforeAll, beforeEach, expect, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import {
  activeStore,
  closeAccountStore,
  initialize,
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
  try {
    flushSync(() => root.unmount());
    await lockVault();
  } finally {
    closeAccountStore();
    try {
      await deleteAllAccountStores();
    } finally {
      container.remove();
      viewport.remove();
      stylesheet.remove();
      useVault.reset();
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
    }
  }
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
  useVault.setState({ selected: a.id });
  mount();
  await initialize();
  await expect.element(page.getByLabelText("ページタイトル")).toHaveValue("Alpha");
  return { a, b };
}
export function registerFixtureHooks(options: { seedVault: boolean } = { seedVault: true }) {
  if (options.seedVault) {
    beforeAll(beforeAllFixture1);
    afterAll(() => initial.keys.clear());
  }
  beforeEach(beforeEachFixture2);
  afterEach(afterEachFixture3);
}

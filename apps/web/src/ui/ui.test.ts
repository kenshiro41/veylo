import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import {
  activeStore,
  openAccountStore,
  openVault,
  save,
  useVault,
} from "@/application/vault.client";
import { registerFixtureHooks, container, initial, mount } from "@/ui/ui.fixture";
import { createItem } from "@veylo/core";
import { encryptItem, generateRecoveryKey, setupSyncedVault } from "@veylo/crypto";
import { registerAccount } from "@veylo/storage";
import { requireValue } from "../../../../tests/fixtures/required";
import { testSession } from "../../../../tests/fixtures/session";
registerFixtureHooks();
it("shows password mismatch errors, permits recovery, and clears secrets when locking", async () => {
  mount();
  await expect
    .element(page.getByRole("heading", { name: "Veylo を使い始める", exact: true }))
    .toBeVisible();
  await page.getByRole("button", { name: "テーマ切り替え", exact: true }).click();
  expect(localStorage.getItem("veylo-theme")).toBe("dark");
  await page.getByRole("button", { name: "新しく始める", exact: true }).click();
  await page.getByRole("button", { name: "この端末だけで使う", exact: true }).click();
  await page
    .getByLabelText("マスターパスワード", { exact: true })
    .fill("component test master password");
  await page.getByLabelText("マスターパスワード（確認）").fill("different master password");
  await page.getByRole("button", { name: "保管庫をつくる", exact: true }).click();
  await expect.element(page.getByRole("alert")).toMatchTextContent(/パスワードが一致しません/);
  expect(activeStore()).toBeNull();
  await page.getByRole("button", { name: "エラーを閉じる", exact: true }).click();
  await page.getByLabelText("マスターパスワード（確認）").fill("component test master password");
  await page.getByRole("button", { name: "保管庫をつくる", exact: true }).click();
  await expect.element(page.getByRole("dialog")).toMatchTextContent(/復旧キーを保管してください/);
  const key = requireValue(document.querySelector(".recovery-key")).textContent;
  expect(key).toMatch(/^[A-Za-z0-9_-]{43}$/);
  await page.getByRole("button", { name: "安全な場所に保管しました", exact: true }).click();
  await expect.element(page.getByLabelText("ページタイトル")).toHaveValue("使い方");
  await page.getByRole("button", { name: "ロック", exact: true }).click();
  await expect
    .element(page.getByRole("heading", { name: "保管庫を開く", exact: true }))
    .toBeVisible();
  expect(document.body.textContent).not.toContain(key);
  expect(document.querySelector(".bn-editor")).toBeNull();
});
it("downloads authenticated cloud pages immediately after unlocking an empty local vault", async () => {
  const store = await openAccountStore(initial.bundle.id);
  registerAccount(initial.bundle.id, "cloud", true);
  await store.meta.put({ key: "bundle", value: initial.bundle });
  const item = { ...createItem(), title: "Remote page after unlock" };
  const vault = initial.bundle.vaults[0];
  const encrypted = await encryptItem(
    requireValue(initial.keys.get(vault.id)),
    vault.id,
    1,
    item.id,
    item,
  );
  const event = { item: encrypted, mutationId: encrypted.revisionId, cursor: 1, version: 1 };
  vi.stubGlobal(
    "WebSocket",
    class {
      addEventListener() {}
      close() {}
    },
  );
  vi.stubGlobal(
    "fetch",
    vi.fn(async (path: string) => {
      if (path === "/api/me")
        return Response.json({
          userId: initial.bundle.id,
          deviceId: crypto.randomUUID(),
          approved: true,
        });
      if (path === "/api/keys") return Response.json({ bundle: initial.bundle, version: 1 });
      if (path === "/api/workspaces") return Response.json([]);
      if (path === "/api/turnstile/status") return Response.json({ ok: true });
      return Response.json({ events: [event], cursor: 1, more: false });
    }),
  );
  mount();
  await expect.poll(() => useVault.getState().syncStatus).toBe("保管庫を解除して同期してください");
  expect(await store.items.count()).toBe(0);
  await page.getByText("別の方法を使用", { exact: true }).click();
  await page.getByRole("button", { name: "アクセスを回復する", exact: true }).click();
  await page.getByLabelText("復旧キー", { exact: true }).fill(initial.recoveryKey);
  await page.getByRole("button", { name: "保管庫を解除", exact: true }).click();
  await expect.poll(() => useVault.getState().items[0]?.title, { timeout: 5000 }).toBe(item.title);
  await expect.element(page.getByLabelText("ページタイトル")).toHaveValue(item.title);
  expect((await store.items.get(item.id))?.item).toEqual(encrypted);
});
it("renders untrusted page fields and rich text without executing HTML or unsafe links", async () => {
  const attack = '<img src=x onerror="alert(1)"><svg onload="alert(2)"></svg>';
  const alert = vi.spyOn(window, "alert").mockImplementation(() => {});
  const open = vi.spyOn(window, "open").mockImplementation(() => null);
  const store = await openAccountStore(initial.bundle.id);
  registerAccount(initial.bundle.id, "local", true);
  await store.meta.put({ key: "bundle", value: initial.bundle });
  await openVault(initial.recoveryKey, true);
  const item = {
    ...createItem(),
    title: attack,
    icon: "<svg/onload=1>",
    tags: ['<img src=x onerror="alert(7)">'],
    blocks: [
      { type: "paragraph", content: attack },
      ...[
        "javascript:alert(3)",
        "JaVaScRiPt:alert(4)",
        "java\nscript:alert(5)",
        "data:text/html,<script>alert(6)</script>",
      ].map((href, index) => ({
        type: "paragraph",
        content: [{ type: "link", href, content: `unsafe link ${index}` }],
      })),
      {
        type: "paragraph",
        content: [{ type: "link", href: "https://example.com/", content: "safe link" }],
      },
    ],
  };
  await save(item);
  mount();
  await page.getByRole("navigation", { name: "ページ一覧" }).getByRole("button").click();
  await expect.element(page.getByLabelText("ページタイトル")).toHaveValue(attack);
  await expect.poll(() => container.querySelector(".bn-editor")?.textContent).toContain(attack);
  expect(container.querySelector("[onerror], [onload], script")).toBeNull();
  for (let index = 0; index < 4; index++) {
    const link = page.getByRole("link", { name: `unsafe link ${index}`, exact: true });
    await expect.element(link).toHaveAttribute("href", "");
    await link.click();
  }
  await expect
    .element(page.getByRole("link", { name: "safe link", exact: true }))
    .toHaveAttribute("href", "https://example.com/");
  expect(alert).not.toHaveBeenCalled();
  expect(open.mock.calls.every(([url]) => url === location.href)).toBe(true);
});
it("distinguishes unlocking a signed-in passkey vault from signing in again", async () => {
  const created = await setupSyncedVault(generateRecoveryKey());
  created.vakBytes.fill(0);
  created.keys.clear();
  const store = await openAccountStore(created.bundle.id);
  registerAccount(created.bundle.id, "cloud", true);
  await store.meta.put({ key: "bundle", value: created.bundle });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (path: string) => {
      if (path === "/api/me")
        return Response.json({ ...testSession(true), userId: created.bundle.id });
      if (path === "/api/keys") return Response.json({ bundle: created.bundle, version: 1 });
      return Response.json([]);
    }),
  );
  mount();
  await expect
    .element(page.getByRole("heading", { name: "保管庫のロックを解除", exact: true }))
    .toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "パスキーで解除", exact: true }))
    .toBeVisible();
  useVault.setState({ session: null });
  await expect
    .element(page.getByRole("heading", { name: "保管庫にログイン", exact: true }))
    .toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "パスキーでログイン", exact: true }))
    .toBeVisible();
});

import { createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { flushSync } from "react-dom";
import { page } from "vitest/browser";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import App from "./app.client";
import { db, lockVault, openVault, save, useVault } from "../application/vault.client";
import { createItem } from "@veylo/core";
import { setup } from "@veylo/crypto";
import "../styles.css";

let root: Root;
let container: HTMLDivElement;
let viewport: HTMLMetaElement;
let initial: Awaited<ReturnType<typeof setup>>;
beforeAll(async () => {
  initial = await setup("component test master password");
});
beforeEach(async () => {
  await db.open();
  localStorage.clear();
  useVault.setState(useVault.getInitialState(), true);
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
});
afterEach(async () => {
  flushSync(() => root.unmount());
  await lockVault();
  await db.delete();
  container.remove();
  viewport.remove();
  useVault.setState(useVault.getInitialState(), true);
  vi.unstubAllGlobals();
});
const mount = () => flushSync(() => root.render(createElement(App)));

async function workspace() {
  await db.meta.put({ key: "bundle", value: initial.bundle });
  await openVault(initial.recoveryKey, true);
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
    .element(page.getByRole("heading", { name: "保管庫を解除", exact: true }))
    .toBeVisible();
  await page.getByRole("button", { name: "復旧キーで解除する", exact: true }).click();
  await page.getByLabelText("復旧キー", { exact: true }).fill(initial.recoveryKey);
  await page.getByRole("button", { name: "保管庫を解除", exact: true }).click();
  await expect.element(page.getByLabelText("ページタイトル")).toHaveValue("Alpha");
  return { a, b };
}

it("shows password mismatch errors, permits recovery, and clears secrets when locking", async () => {
  mount();
  await expect
    .element(page.getByRole("heading", { name: "保管庫を作成", exact: true }))
    .toBeVisible();
  await page.getByRole("button", { name: "テーマ切り替え", exact: true }).click();
  expect(localStorage.getItem("veylo-theme")).toBe("dark");
  await page
    .getByLabelText("マスターパスワード", { exact: true })
    .fill("component test master password");
  await page.getByLabelText("マスターパスワード（確認）").fill("different master password");
  await page.getByRole("button", { name: "保管庫をつくる", exact: true }).click();
  await expect.element(page.getByRole("alert")).toMatchTextContent(/パスワードが一致しません/);
  expect(await db.bundle()).toBeUndefined();
  await page.getByRole("button", { name: "エラーを閉じる", exact: true }).click();
  await page.getByLabelText("マスターパスワード（確認）").fill("component test master password");
  await page.getByRole("button", { name: "保管庫をつくる", exact: true }).click();
  await expect.element(page.getByRole("dialog")).toMatchTextContent(/復旧キーを保管してください/);
  const key = document.querySelector(".recovery-key")!.textContent!;
  expect(key).toMatch(/^[A-Za-z0-9_-]{43}$/);
  await page.getByRole("button", { name: "安全な場所に保管しました", exact: true }).click();
  await expect.element(page.getByLabelText("ページタイトル")).toHaveValue("使い方");
  await page.getByRole("button", { name: "ロック", exact: true }).click();
  await expect
    .element(page.getByRole("heading", { name: "保管庫を解除", exact: true }))
    .toBeVisible();
  expect(document.body.textContent).not.toContain(key);
  expect(document.querySelector(".bn-editor")).toBeNull();
});

it("filters collapsed descendants, tags and favorites and persists edits through the UI", async () => {
  const { a, b } = await workspace();
  await page.getByRole("button", { name: "Alphaの子ページを折りたたむ", exact: true }).click();
  await page.getByLabelText("ページを検索").fill("Beta");
  await expect
    .element(page.getByRole("navigation", { name: "ページ一覧" }))
    .toMatchTextContent(/Beta/);
  await page.getByLabelText("ページを検索").fill("no match");
  await expect
    .element(page.getByRole("navigation", { name: "ページ一覧" }))
    .toMatchTextContent(/見つかりませんでした/);
  await page.getByLabelText("ページを検索").fill("");
  await page.getByRole("button", { name: "Alphaの子ページを展開", exact: true }).click();
  await page.getByRole("button", { name: "お気に入り", exact: true }).click();
  await expect
    .element(page.getByRole("navigation", { name: "ページ一覧" }))
    .not.toMatchTextContent(/Beta/);
  await page.getByRole("button", { name: /すべてのメモ/ }).click();
  await page.getByRole("button", { name: /personal/ }).click();
  await expect
    .element(page.getByRole("navigation", { name: "ページ一覧" }))
    .not.toMatchTextContent(/Alpha/);
  await page.getByRole("button", { name: "解除", exact: true }).click();
  await page.getByLabelText("ページタイトル").fill("Renamed Alpha");
  await page.getByRole("button", { name: "タグ", exact: true }).click();
  await page.getByRole("combobox", { name: "タグを検索", exact: true }).fill("work, , new");
  await page.getByRole("option", { name: "「work, , new」を追加", exact: true }).click();
  await page.getByLabelText("ページタイトル").click();
  await page.getByRole("button", { name: "お気に入りに切り替え", exact: true }).click();
  await page.getByRole("button", { name: "ページアイコンを変更", exact: true }).click();
  await page.getByRole("button", { name: "ロック", exact: true }).click();
  await openVault(initial.recoveryKey, true);
  expect(useVault.getState().items.find((item) => item.id === a.id)).toMatchObject({
    title: "Renamed Alpha",
    tags: ["work", "new"],
    favorite: false,
    icon: "🌿",
  });
  expect(useVault.getState().items.find((item) => item.id === b.id)?.parentId).toBe(a.id);
});

it("searches page tags, selects multiple existing tags and saves additions and removals", async () => {
  const { a, b } = await workspace();
  const tags = page.getByRole("button", { name: "タグ", exact: true });
  const search = page.getByRole("combobox", { name: "タグを検索", exact: true });
  await tags.click();
  await expect.element(page.getByRole("option", { name: "work", exact: true })).toBeVisible();
  await expect.element(page.getByRole("option", { name: "personal", exact: true })).toBeVisible();
  await search.fill("ERSON");
  await expect.element(page.getByRole("option", { name: "personal", exact: true })).toBeVisible();
  await expect
    .element(page.getByRole("option", { name: "work", exact: true }))
    .not.toBeInTheDocument();
  await page.getByRole("option", { name: "personal", exact: true }).click();
  expect(useVault.getState().items.find((item) => item.id === a.id)?.tags).toEqual([
    "work",
    "personal",
  ]);
  await search.fill("personal");
  await expect
    .element(page.getByRole("option", { name: "「personal」を追加", exact: true }))
    .not.toBeInTheDocument();
  await search.fill("新規タグ");
  await page.getByRole("option", { name: "「新規タグ」を追加", exact: true }).click();
  await search.fill("work");
  await page.getByRole("option", { name: "work", exact: true }).click();
  await page.getByLabelText("ページタイトル").click();
  await expect.element(tags).toHaveTextContent("personal, 新規タグ");
  await page
    .getByRole("navigation", { name: "ページ一覧" })
    .getByRole("button", { name: /Beta/ })
    .click();
  await expect.element(tags).toHaveTextContent("personal");
  await tags.click();
  await expect.element(search).toHaveValue("");
  await page.getByLabelText("ページタイトル").click();
  await page.getByRole("button", { name: "ロック", exact: true }).click();
  await openVault(initial.recoveryKey, true);
  expect(useVault.getState().items.find((item) => item.id === a.id)?.tags).toEqual([
    "personal",
    "新規タグ",
  ]);
  expect(useVault.getState().items.find((item) => item.id === b.id)?.tags).toEqual(["personal"]);
});

it.each([
  {
    description: "a tag name exceeds 40 characters",
    query: "あ".repeat(41),
    count: 1,
    message: "タグ名は40文字以内で入力してください。",
  },
  {
    description: "comma-separated additions exceed 20 tags",
    query: "追加1, 追加2",
    count: 19,
    message:
      "タグは1ページにつき20個まで登録できます。不要なタグを削除してから追加してください。",
  },
  {
    description: "selecting an existing tag exceeds 20 tags",
    query: "personal",
    count: 20,
    message:
      "タグは1ページにつき20個まで登録できます。不要なタグを削除してから追加してください。",
  },
])("shows an actionable validation message when $description", async ({ query, count, message }) => {
  const { a } = await workspace();
  const tags = Array.from({ length: count }, (_, i) => `タグ${i}`);
  await save({ ...a, tags });
  const revisions = await db.revisions.count();
  await page.getByRole("button", { name: "タグ", exact: true }).click();
  await page.getByRole("combobox", { name: "タグを検索", exact: true }).fill(query);
  await page
    .getByRole("option", { name: query === "personal" ? query : `「${query}」を追加`, exact: true })
    .click();
  const alert = page.getByRole("alert").filter({ hasText: message });
  await expect.element(alert).toBeVisible();
  await expect.element(alert).toHaveTextContent(message);
  expect(useVault.getState().items.find((item) => item.id === a.id)?.tags).toEqual(tags);
  expect(await db.revisions.count()).toBe(revisions);
});

it("accepts a corrected 40-character tag at the 20-tag limit and persists it", async () => {
  const { a } = await workspace();
  const tags = Array.from({ length: 19 }, (_, i) => `タグ${i}`);
  await save({ ...a, tags });
  const search = page.getByRole("combobox", { name: "タグを検索", exact: true });
  await page.getByRole("button", { name: "タグ", exact: true }).click();
  await search.fill("あ".repeat(41));
  await page.getByRole("option", { name: `「${"あ".repeat(41)}」を追加`, exact: true }).click();
  await expect
    .element(page.getByRole("alert").filter({ hasText: "タグ名は40文字以内で入力してください。" }))
    .toHaveTextContent("タグ名は40文字以内で入力してください。");
  await page.getByRole("button", { name: "エラーを閉じる", exact: true }).click();
  await page.getByRole("button", { name: "タグ", exact: true }).click();
  const name = "あ".repeat(40);
  await search.fill(`${name}, タグ0`);
  await page.getByRole("option", { name: `「${name}, タグ0」を追加`, exact: true }).click();
  await page.getByLabelText("ページタイトル").click();
  await page.getByRole("button", { name: "ロック", exact: true }).click();
  await openVault(initial.recoveryKey, true);
  expect(useVault.getState().items.find((item) => item.id === a.id)?.tags).toEqual([
    ...tags,
    name,
  ]);
});

it("loads history, cancels deletion, and confirms deletion without losing child pages", async () => {
  const { a, b } = await workspace();
  await page.getByLabelText("ページタイトル").fill("Updated Alpha");
  await page.getByRole("button", { name: "変更履歴", exact: true }).click();
  await expect.element(page.getByRole("dialog")).toMatchTextContent(/Alpha/);
  await page.getByRole("button", { name: "閉じる", exact: true }).click();
  await page.getByRole("button", { name: "削除", exact: true }).click();
  await page.getByRole("button", { name: "キャンセル", exact: true }).click();
  await expect.element(page.getByLabelText("ページタイトル")).toHaveValue("Updated Alpha");
  await page.getByRole("button", { name: "削除", exact: true }).click();
  await page.getByRole("button", { name: "削除する", exact: true }).click();
  await expect.element(page.getByLabelText("ページタイトル")).toHaveValue("Beta");
  expect(useVault.getState().items).toEqual([{ ...b, parentId: null }]);
  expect((await db.items.get(a.id))?.item.deleted).toBe(true);
});

it("recovers an import preview after invalid input and encrypts the confirmed import", async () => {
  await workspace();
  await page.getByRole("button", { name: "Notionからインポート", exact: true }).click();
  await expect
    .element(page.getByRole("button", { name: "インポート", exact: true }))
    .toBeDisabled();
  const input = page.getByLabelText("Notionエクスポートファイル");
  await input.upload(new File(["bad zip"], "invalid.zip"));
  await expect.element(page.getByRole("dialog").getByRole("alert")).toMatchTextContent(/ZIP/);
  await input.upload(new File(["# Imported\n\nnew content"], "page.md"));
  await expect.element(page.getByRole("dialog")).toMatchTextContent(/1ページ・0\s*件の添付/);
  await page.getByRole("button", { name: "インポート", exact: true }).click();
  await expect.element(page.getByLabelText("ページタイトル")).toHaveValue("Imported");
  expect(useVault.getState().items).toHaveLength(3);
  expect(JSON.stringify(await db.items.toArray())).not.toContain("new content");
});

import { expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { save, useVault } from "@/application/vault.client";
import { registerFixtureHooks, initial, workspace } from "@/ui/ui.fixture";
import { createItem } from "@veylo/core";
registerFixtureHooks();
it("filters collapsed descendants, tags and favorites and persists edits through the UI", async () => {
  const { a, b } = await workspace();
  await page.getByRole("button", { name: "Alphaの子ページを折りたたむ", exact: true }).click();
  await page.getByRole("button", { name: "検索", exact: true }).click();
  await page.getByLabelText("ページを検索").fill("Beta");
  await expect
    .element(page.getByRole("navigation", { name: "ページ一覧" }))
    .toMatchTextContent(/Beta/);
  const search = page.getByLabelText("ページを検索");
  await search.fill("no match");
  const resultStatus = page.getByRole("navigation", { name: "ページ一覧" }).getByRole("status");
  await expect.element(resultStatus).toHaveTextContent("見つかりませんでした");
  await expect.element(search).toHaveFocus();
  await search.fill("");
  await expect.element(resultStatus).toHaveTextContent("");
  await page.getByRole("button", { name: "Alphaの子ページを展開", exact: true }).click();
  const allNotes = page.getByRole("button", { name: /すべてのページ/ });
  const favorites = page.getByRole("button", { name: "お気に入り", exact: true });
  await expect.element(allNotes).toHaveAttribute("aria-pressed", "true");
  await expect.element(favorites).toHaveAttribute("aria-pressed", "false");
  await favorites.click();
  await expect.element(allNotes).toHaveAttribute("aria-pressed", "false");
  await expect.element(favorites).toHaveAttribute("aria-pressed", "true");
  await expect
    .element(page.getByRole("navigation", { name: "ページ一覧" }))
    .not.toMatchTextContent(/Beta/);
  await allNotes.click();
  await expect.element(allNotes).toHaveAttribute("aria-pressed", "true");
  const tagTrigger = page.getByRole("button", { name: "タグ", exact: true });
  await tagTrigger.click();
  const personalTag = page.getByRole("option", { name: "personal", exact: true });
  await expect.element(personalTag).toHaveAttribute("aria-selected", "false");
  await personalTag.click();
  await expect
    .element(page.getByRole("navigation", { name: "ページ一覧" }))
    .not.toMatchTextContent(/Alpha/);
  const clearTag = page.getByRole("button", { name: "#personal を解除", exact: true });
  clearTag.element().focus();
  await expect.element(clearTag).toHaveFocus();
  await userEvent.keyboard("{Enter}");
  await expect.element(tagTrigger).toHaveFocus();
  await expect
    .element(page.getByRole("navigation", { name: "ページ一覧" }))
    .toMatchTextContent(/Alpha/);
  await userEvent.keyboard("{Enter}");
  await expect.element(personalTag).toHaveAttribute("aria-selected", "false");
  await personalTag.click();
  await expect
    .element(page.getByRole("navigation", { name: "ページ一覧" }))
    .not.toMatchTextContent(/Alpha/);
  clearTag.element().focus();
  await userEvent.keyboard(" ");
  await expect.element(tagTrigger).toHaveFocus();
  await expect
    .element(page.getByRole("navigation", { name: "ページ一覧" }))
    .toMatchTextContent(/Alpha/);
  await page.getByLabelText("ページタイトル").fill("Renamed Alpha");
  await page.getByRole("button", { name: /^タグ / }).click();
  await page.getByRole("combobox", { name: "タグを検索", exact: true }).fill("work, , new");
  await expect.element(page.getByRole("status", { name: "検索結果" })).toHaveTextContent("");
  await page.getByRole("option", { name: "「work, , new」を追加", exact: true }).click();
  await page.getByLabelText("ページタイトル").click();
  const favorite = page.getByRole("button", { name: "お気に入りから外す", exact: true });
  await expect.element(favorite).toHaveAttribute("aria-pressed", "true");
  await favorite.click();
  await expect
    .element(page.getByRole("button", { name: "お気に入りに追加", exact: true }))
    .toHaveAttribute("aria-pressed", "false");
  const icon = page.getByRole("button", { name: "ページアイコンを変更", exact: true });
  await icon.click();
  const emojiSearch = page.getByRole("combobox", { name: "絵文字を検索" });
  await expect.element(emojiSearch).toHaveFocus();
  await emojiSearch.fill("はーぶ");
  await page.getByRole("option", { name: "ハーブ", exact: true }).click();
  await expect.element(icon).toHaveTextContent("🌿");
  await page.getByRole("button", { name: "ロック", exact: true }).click();
  await expect.poll(() => useVault.getState().phase).toBe("locked");
  await expect
    .element(page.getByRole("heading", { name: "保管庫のロックを解除", exact: true }))
    .toBeVisible();
  await page.getByText("別の方法を使用", { exact: true }).click();
  await page.getByRole("button", { name: "アクセスを回復する", exact: true }).click();
  await page.getByLabelText("復旧キー", { exact: true }).fill(initial.recoveryKey);
  await page.getByRole("button", { name: "保管庫を解除", exact: true }).click();
  await expect.element(page.getByLabelText("ページタイトル")).toHaveValue("Renamed Alpha");
  expect(useVault.getState().items.find((item) => item.id === a.id)).toMatchObject({
    title: "Renamed Alpha",
    tags: ["work", "new"],
    favorite: false,
    icon: "🌿",
  });
  expect(useVault.getState().items.find((item) => item.id === b.id)?.parentId).toBe(a.id);
});
it("searches edited page bodies without case sensitivity and restores the unfiltered hierarchy", async () => {
  const { a } = await workspace();
  await save({
    ...a,
    blocks: [{ id: "internal-block-id", type: "paragraph", content: "Unique body content" }],
  });
  await page.getByRole("button", { name: "検索", exact: true }).click();
  await page.getByLabelText("ページを検索").fill("UNIQUE BODY");
  const navigation = page.getByRole("navigation", { name: "ページ一覧" });
  await expect.element(navigation).toMatchTextContent(/Alpha/);
  await expect.element(navigation).not.toMatchTextContent(/Beta/);
  await page.getByLabelText("ページを検索").fill("internal-block-id");
  await expect.element(navigation).toMatchTextContent(/見つかりませんでした/);
  await save({ ...a, blocks: [{ type: "paragraph", content: "internal-block-id" }] });
  await expect.element(navigation).toMatchTextContent(/Alpha/);
  await expect.element(navigation).not.toMatchTextContent(/Beta/);
  await page.getByLabelText("ページを検索").fill("PERSONAL");
  await expect.element(navigation).toMatchTextContent(/Beta/);
  await expect.element(navigation).not.toMatchTextContent(/Alpha/);
  await page.getByLabelText("ページを検索").fill("");
  await expect.element(navigation).toMatchTextContent(/Alpha.*Beta/);
});

it("reorders the selected page with click controls while preserving selection", async () => {
  const { a } = await workspace();
  const next = { ...createItem(), title: "Gamma", order: a.order + 1 };
  await save(next);
  const nav = page.getByRole("navigation", { name: "ページ一覧" });
  await nav.getByRole("button", { name: "選択ページの並べ替え", exact: true }).click();
  const up = nav.getByRole("button", { name: "上へ移動", exact: true });
  const down = nav.getByRole("button", { name: "下へ移動", exact: true });
  await expect.element(up).toHaveAttribute("aria-disabled", "true");
  await down.click();
  await expect.element(nav).toMatchTextContent(/Gamma.*Alpha/);
  expect(useVault.getState().selected).toBe(a.id);
  await expect.element(down).toHaveAttribute("aria-disabled", "true");
  await up.click();
  await expect.element(nav).toMatchTextContent(/Alpha.*Gamma/);
});

it("announces an empty parent search without moving focus", async () => {
  await workspace();
  await page.getByRole("button", { name: /^親ページ / }).click();
  const input = page.getByRole("combobox", { name: "親ページを検索" });
  const result = page.getByRole("status", { name: "検索結果" });
  await input.fill("no matching parent");
  await expect.element(result).toHaveTextContent("結果が見つかりません");
  await expect.element(input).toHaveFocus();
  await input.fill("");
  await expect.element(result).toHaveTextContent("");
});

it("reorders a filtered child among its siblings and persists the hierarchy", async () => {
  const { a, b } = await workspace();
  const sibling = { ...createItem(a.id), title: "Hidden sibling", order: b.order + 1 };
  await save(sibling);
  await page.getByRole("button", { name: "検索", exact: true }).click();
  const search = page.getByLabelText("ページを検索");
  await search.fill("Beta");
  const nav = page.getByRole("navigation", { name: "ページ一覧" });
  await nav.getByTestId("page-link").click();
  await nav.getByRole("button", { name: "選択ページの並べ替え", exact: true }).click();
  const down = nav.getByRole("button", { name: "下へ移動", exact: true });
  await down.click();
  await expect.element(down).toHaveAttribute("aria-disabled", "true");
  await expect.element(down).toHaveFocus();
  expect(useVault.getState().selected).toBe(b.id);
  await search.fill("");
  await expect.element(nav).toMatchTextContent(/Alpha.*Hidden sibling.*Beta/);
  await page.getByRole("button", { name: "ロック", exact: true }).click();
  await page.getByText("別の方法を使用", { exact: true }).click();
  await page.getByRole("button", { name: "アクセスを回復する", exact: true }).click();
  await page.getByLabelText("復旧キー", { exact: true }).fill(initial.recoveryKey);
  await page.getByRole("button", { name: "保管庫を解除", exact: true }).click();
  await expect.element(nav).toMatchTextContent(/Alpha.*Hidden sibling.*Beta/);
  expect(useVault.getState().items.find((item) => item.id === b.id)?.parentId).toBe(a.id);
});

it("applies the selected palette to the workspace and real editor across theme switches", async () => {
  localStorage.setItem("veylo-theme", "dark");
  await workspace();
  const editor = page.getByLabelText("ページ本文");
  const main = page.getByRole("main");
  const topbar = page.getByTestId("topbar");
  const sidebar = page.getByTestId("sidebar");
  const toggle = page.getByRole("button", { name: "テーマ切り替え", exact: true });
  for (const theme of [
    { dark: true, paper: "rgb(0, 0, 0)", ink: "rgb(237, 237, 237)", sidebarBg: "rgb(8, 8, 8)" },
    {
      dark: false,
      paper: "rgb(255, 255, 255)",
      ink: "rgb(48, 58, 75)",
      sidebarBg: "rgb(241, 245, 252)",
    },
    { dark: true, paper: "rgb(0, 0, 0)", ink: "rgb(237, 237, 237)", sidebarBg: "rgb(8, 8, 8)" },
  ]) {
    await ensureThemeMode(toggle, theme.dark);
    await expect.element(main).toHaveStyle({ backgroundColor: theme.paper });
    await expect.element(topbar).toHaveStyle({ backgroundColor: theme.paper });
    await expect.element(sidebar).toHaveStyle({ backgroundColor: theme.sidebarBg });
    await expect.element(editor).toHaveStyle({ backgroundColor: theme.paper, color: theme.ink });
    const style = getComputedStyle(editor.element());
    expect(style.getPropertyValue("--bn-colors-editor-background").trim()).toBe(
      style.getPropertyValue("--paper").trim(),
    );
    expect(style.getPropertyValue("--bn-colors-menu-background").trim()).toBe(
      style.getPropertyValue("--paper").trim(),
    );
    expect(style.getPropertyValue("--bn-colors-editor-text").trim()).toBe(
      style.getPropertyValue("--ink").trim(),
    );
  }
});

it("locks and unlocks a page, switches editor and metadata to read-only, and persists across reload", async () => {
  const { a } = await workspace();
  const title = page.getByLabelText("ページタイトル");
  const editor = page.getByLabelText("ページ本文");
  const iconButton = page.getByRole("button", { name: "ページアイコンを変更", exact: true });
  const tagSelect = page.getByRole("button", { name: /^タグ / });
  const parentSelect = page.getByRole("button", { name: /^親ページ / });

  const lockButton = page.getByRole("button", { name: "ページをロック", exact: true });
  await expect.element(lockButton).toHaveAttribute("aria-pressed", "false");
  await expect.element(editor).toHaveAttribute("contenteditable", "true");
  await expect
    .element(page.getByRole("button", { name: "ゴミ箱へ移動", exact: true }))
    .toBeVisible();

  await lockButton.click();

  const unlockButton = page.getByRole("button", { name: "ページのロックを解除", exact: true });
  await expect.element(unlockButton).toHaveAttribute("aria-pressed", "true");
  await expect.element(page.getByTestId("document")).toHaveAttribute("data-locked", "true");
  await expect.element(page.getByTestId("page-lock-badge")).toHaveTextContent("ロック中");
  await expect
    .element(page.getByTestId("document-readonly-footer"))
    .toHaveTextContent("ロック中（閲覧のみ）");
  await expect.element(title).toHaveAttribute("readonly", "");
  await expect.element(title).toHaveAttribute("inputmode", "none");
  await expect.element(editor).toHaveAttribute("contenteditable", "false");
  await expect.element(iconButton).toBeDisabled();
  await expect.element(tagSelect).toBeDisabled();
  await expect.element(parentSelect).toBeDisabled();
  await expect
    .element(page.getByRole("button", { name: "ゴミ箱へ移動", exact: true }))
    .not.toBeInTheDocument();

  // Persist across vault lock and unlock (reloading from Dexie).
  await page.getByRole("button", { name: "ロック", exact: true }).click();
  await expect.poll(() => useVault.getState().phase).toBe("locked");
  await page.getByText("別の方法を使用", { exact: true }).click();
  await page.getByRole("button", { name: "アクセスを回復する", exact: true }).click();
  await page.getByLabelText("復旧キー", { exact: true }).fill(initial.recoveryKey);
  await page.getByRole("button", { name: "保管庫を解除", exact: true }).click();

  await expect.element(unlockButton).toHaveAttribute("aria-pressed", "true");
  await expect.element(editor).toHaveAttribute("contenteditable", "false");
  expect(useVault.getState().items.find((item) => item.id === a.id)?.locked).toBe(true);

  // Unlocking restores editing controls.
  await unlockButton.click();
  await expect.element(lockButton).toHaveAttribute("aria-pressed", "false");
  await expect.element(page.getByTestId("page-lock-badge")).not.toBeInTheDocument();
  await expect.element(title).not.toHaveAttribute("readonly");
  await expect.element(title).not.toHaveAttribute("inputmode");
  await expect.element(editor).toHaveAttribute("contenteditable", "true");
  await expect.element(iconButton).toBeEnabled();
  await expect.element(tagSelect).toBeEnabled();
  await expect.element(parentSelect).toBeEnabled();
  await expect
    .element(page.getByRole("button", { name: "ゴミ箱へ移動", exact: true }))
    .toBeVisible();
  expect(useVault.getState().items.find((item) => item.id === a.id)?.locked).toBe(false);
});

async function ensureThemeMode(toggle: ReturnType<typeof page.getByRole>, dark: boolean) {
  if (dark !== (localStorage.getItem("veylo-theme") === "dark")) await toggle.click();
}

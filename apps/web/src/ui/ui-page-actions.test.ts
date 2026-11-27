import { expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { openVault, save, useVault } from "@/application/vault.client";
import { currentDb, registerFixtureHooks, initial, workspace } from "@/ui/ui.fixture";
registerFixtureHooks();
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
  expect(useVault.getState().items.find((item) => item.id === a.id)?.tags).toEqual([...tags, name]);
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
  expect((await currentDb().items.get(a.id))?.item.deleted).toBe(true);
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
  expect(JSON.stringify(await currentDb().items.toArray())).not.toContain("new content");
});
it("excludes self and descendant pages from the parent page selector options", async () => {
  const { a, b } = await workspace();
  const grandchild = { ...a, id: crypto.randomUUID(), title: "Gamma", parentId: b.id, order: 2 };
  const sibling = { ...a, id: crypto.randomUUID(), title: "Delta", parentId: null, order: 3 };
  await save(grandchild);
  await save(sibling);
  useVault.setState({ selected: a.id });
  await page.getByRole("button", { name: /^親ページ / }).click();
  await expect
    .element(page.getByRole("option", { name: "親ページなし", exact: true }))
    .toBeVisible();
  await expect.element(page.getByRole("option", { name: "Delta", exact: true })).toBeVisible();
  await expect
    .element(page.getByRole("option", { name: "Alpha", exact: true }))
    .not.toBeInTheDocument();
  await expect
    .element(page.getByRole("option", { name: "Beta", exact: true }))
    .not.toBeInTheDocument();
  await expect
    .element(page.getByRole("option", { name: "Gamma", exact: true }))
    .not.toBeInTheDocument();
});

it("restores focus to the history trigger after dismissing the dialog with Escape", async () => {
  await workspace();
  const trigger = page.getByRole("button", { name: "変更履歴", exact: true });
  await trigger.click();
  await expect.element(page.getByRole("dialog")).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
  await expect.element(trigger).toHaveFocus();
});
it("focuses tag search on opening and restores focus after Escape", async () => {
  await workspace();
  const trigger = page.getByRole("button", { name: "タグ", exact: true });
  await trigger.click();
  await expect.element(page.getByRole("combobox", { name: "タグを検索" })).toHaveFocus();
  await userEvent.keyboard("{Escape}");
  await expect.element(trigger).toHaveFocus();
});
it("exposes selected and cleared tags in the trigger accessible description", async () => {
  const { a, b } = await workspace();
  await save({ ...a, tags: [] });
  await save({ ...b, tags: ["タグA", "タグB"] });
  const trigger = page.getByRole("button", { name: "タグ", exact: true });
  await expect.element(trigger).toHaveAccessibleDescription("未選択（選択・追加）");
  await trigger.click();
  const first = page.getByRole("option", { name: "タグA", exact: true });
  await first.click();
  await userEvent.keyboard("{Escape}");
  await expect.element(trigger).toHaveAccessibleDescription("タグA");
  await trigger.click();
  await page.getByRole("option", { name: "タグB", exact: true }).click();
  await userEvent.keyboard("{Escape}");
  await expect.element(trigger).toHaveAccessibleDescription("タグA、タグB");
  await trigger.click();
  await first.click();
  await userEvent.keyboard("{Escape}");
  await expect.element(trigger).toHaveAccessibleDescription("タグB");
  await trigger.click();
  await page.getByRole("option", { name: "タグB", exact: true }).click();
  await userEvent.keyboard("{Escape}");
  await expect.element(trigger).toHaveAccessibleDescription("未選択（選択・追加）");
});

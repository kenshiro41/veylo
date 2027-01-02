import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { openVault, save, useVault } from "@/application/vault.client";
import { currentDb, registerFixtureHooks, initial, workspace } from "@/ui/ui.fixture";
registerFixtureHooks();
it("accepts a corrected 40-character tag at the 20-tag limit and persists it", async () => {
  const { a } = await workspace();
  const tags = Array.from({ length: 19 }, (_, i) => `タグ${i}`);
  await save({ ...a, tags });
  const search = page.getByRole("combobox", { name: "タグを検索", exact: true });
  await page.getByRole("button", { name: /^タグ / }).click();
  await search.fill("あ".repeat(41));
  await page.getByRole("option", { name: `「${"あ".repeat(41)}」を追加`, exact: true }).click();
  await expect
    .element(page.getByRole("alert").filter({ hasText: "タグ名は40文字以内で入力してください。" }))
    .toHaveTextContent("タグ名は40文字以内で入力してください。");
  await page.getByRole("button", { name: "エラーを閉じる", exact: true }).click();
  await page.getByRole("button", { name: /^タグ / }).click();
  const name = "あ".repeat(40);
  await search.fill(`${name}, タグ0`);
  await page.getByRole("option", { name: `「${name}, タグ0」を追加`, exact: true }).click();
  await page.getByLabelText("ページタイトル").click();
  await page.getByRole("button", { name: "ロック", exact: true }).click();
  await openVault(initial.recoveryKey);
  expect(useVault.getState().items.find((item) => item.id === a.id)?.tags).toStrictEqual([
    ...tags,
    name,
  ]);
});
it("cancels a page copy and resets the destination to the same level on reopen", async () => {
  const { a, b } = await workspace();
  await page.getByRole("button", { name: /Beta$/ }).click();
  const duplicate = page.getByRole("button", { name: "ページを複製" });
  const dialog = page.getByRole("dialog", { name: "このページを複製しますか？" });
  const child = dialog.getByRole("checkbox", { name: "このページの子ページにする" });
  await duplicate.click();
  await child.click();
  await dialog.getByRole("button", { name: "キャンセル" }).click();
  await expect.element(dialog).not.toBeInTheDocument();
  expect(useVault.getState().items).toHaveLength(2);
  expect(useVault.getState().selected).toBe(b.id);
  await duplicate.click();
  await expect.element(child).not.toBeChecked();
  await dialog.getByRole("button", { name: "複製する" }).click();
  await expect.element(page.getByLabelText("ページタイトル")).toHaveValue("Betaのコピー");
  const { items, selected } = useVault.getState();
  expect(items.find((item) => item.id === selected)?.parentId).toBe(a.id);
});
it("loads history, cancels deletion, and confirms deletion without losing child pages", async () => {
  const { a, b } = await workspace();
  await page.getByLabelText("ページタイトル").fill("Updated Alpha");
  await page.getByRole("button", { name: "変更履歴", exact: true }).click();
  await expect.element(page.getByRole("dialog")).toMatchTextContent(/Alpha/);
  await page.getByRole("button", { name: "閉じる", exact: true }).click();
  await page.getByRole("button", { name: "ゴミ箱へ移動", exact: true }).click();
  await page.getByRole("button", { name: "キャンセル", exact: true }).click();
  await expect.element(page.getByLabelText("ページタイトル")).toHaveValue("Updated Alpha");
  await page.getByRole("button", { name: "ゴミ箱へ移動", exact: true }).click();
  const confirmation = page.getByRole("dialog", { name: "このページをゴミ箱に移動しますか？" });
  await confirmation.getByRole("button", { name: "ゴミ箱に移動", exact: true }).click();
  await expect.element(confirmation).not.toBeInTheDocument();
  await expect.element(page.getByLabelText("ページタイトル")).toHaveValue("Beta");
  expect(useVault.getState().items).toStrictEqual([{ ...b, parentId: null }]);
  await expect.poll(async () => (await currentDb().items.get(a.id))?.item.deleted).toBe(true);
});
it("recovers an import preview after invalid input and encrypts the confirmed import", async () => {
  await workspace();
  await page.getByRole("button", { name: "設定とセキュリティ", exact: true }).click();
  await page
    .getByRole("button", { name: "Markdown・Obsidian・Notionからインポート", exact: true })
    .click();
  await expect
    .element(page.getByRole("button", { name: "インポート", exact: true }))
    .toBeDisabled();
  const input = page.getByLabelText("Markdown・Obsidian・Notionファイル");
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
  const trigger = page.getByRole("button", { name: /^親ページ / });
  const search = page.getByRole("combobox", { name: "親ページを検索" });
  expect(document.querySelectorAll('[role="combobox"], [role="option"]')).toHaveLength(0);
  await trigger.click();
  await expect.element(search).toBeVisible();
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
  await userEvent.keyboard("{Escape}");
  await expect.element(search).not.toBeInTheDocument();
  expect(document.querySelectorAll('[role="combobox"], [role="option"]')).toHaveLength(0);
  await trigger.click();
  await expect.element(page.getByRole("option", { name: "Delta", exact: true })).toBeVisible();
});

it("restores focus to the history trigger after dismissing the dialog with Escape", async () => {
  await workspace();
  const trigger = page.getByRole("button", { name: "変更履歴", exact: true });
  await trigger.click();
  await expect.element(page.getByTestId("history-list")).toBeVisible();
  const dialog = page.getByRole("dialog");
  expect(dialog.element().contains(document.activeElement)).toBe(true);
  await userEvent.keyboard("{Escape}");
  await expect.element(dialog).not.toBeInTheDocument();
  await expect.element(trigger).toHaveFocus();
});
it("focuses tag search on opening and restores focus after Escape", async () => {
  await workspace();
  const trigger = page.getByRole("button", { name: /^タグ / });
  const search = page.getByRole("combobox", { name: "タグを検索" });
  expect(document.querySelectorAll('[role="combobox"], [role="option"]')).toHaveLength(0);
  await trigger.click();
  await expect.element(search).toHaveFocus();
  await userEvent.keyboard("{Escape}");
  await expect.element(trigger).toHaveFocus();
  await expect.element(search).not.toBeInTheDocument();
  expect(document.querySelectorAll('[role="combobox"], [role="option"]')).toHaveLength(0);
  await trigger.click();
  await expect.element(search).toHaveFocus();
});
it("exposes selected and cleared tags in the trigger accessible name", async () => {
  const { a, b } = await workspace();
  await save({ ...a, tags: [] });
  await save({ ...b, tags: ["タグA", "タグB"] });
  const trigger = page.getByRole("button", { name: /^タグ / });
  await expect.element(trigger).toHaveAccessibleName("タグ 未選択（選択・追加）");
  await trigger.click();
  const first = page.getByRole("option", { name: "タグA", exact: true });
  await first.click();
  await userEvent.keyboard("{Escape}");
  await expect.element(trigger).toHaveAccessibleName("タグ タグA");
  await trigger.click();
  await page.getByRole("option", { name: "タグB", exact: true }).click();
  await userEvent.keyboard("{Escape}");
  await expect.element(trigger).toHaveAccessibleName("タグ タグA, タグB");
  await trigger.click();
  await first.click();
  await userEvent.keyboard("{Escape}");
  await expect.element(trigger).toHaveAccessibleName("タグ タグB");
  await trigger.click();
  await page.getByRole("option", { name: "タグB", exact: true }).click();
  await userEvent.keyboard("{Escape}");
  await expect.element(trigger).toHaveAccessibleName("タグ 未選択（選択・追加）");
});

it("allows a locked page to be exported and releases the URL when the browser rejects a download", async () => {
  await workspace();
  await page.getByRole("button", { name: "ページをロック", exact: true }).click();
  const open = page.getByRole("button", { name: "Markdownを書き出す", exact: true });
  const dialog = page.getByRole("dialog", { name: "Markdownを書き出す" });
  const write = dialog.getByRole("button", { name: "書き出す", exact: true });
  const create = vi.spyOn(URL, "createObjectURL");
  const revoke = vi.spyOn(URL, "revokeObjectURL");
  const click = vi
    .spyOn(HTMLAnchorElement.prototype, "click")
    .mockImplementation(() => {})
    .mockImplementationOnce(() => {
      throw new Error("private failure details");
    });
  await open.click();
  await dialog.getByRole("button", { name: "キャンセル" }).click();
  await expect.element(dialog).not.toBeInTheDocument();
  expect(create).not.toHaveBeenCalled();
  await open.click();
  await write.click();
  await expect.element(dialog).toMatchTextContent(/書き出せませんでした/u);
  await expect.element(dialog).not.toMatchTextContent(/private failure details/u);
  expect(revoke).toHaveBeenCalledWith(create.mock.results[0]?.value);
  await write.click();
  await expect.element(dialog).not.toBeInTheDocument();
  expect(click).toHaveBeenCalledTimes(2);
});

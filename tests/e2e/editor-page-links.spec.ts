import { expect, test } from "@playwright/test";
import { addBlankPage } from "../fixtures/browser/ui-regression.fixture";
import { createVault, waitForEditor } from "../fixtures/browser/veylo.fixture";

for (const theme of ["light", "dark"] as const) {
  test.describe(`内部ページメンションとバックリンク (${theme})`, () => {
    test("@検索からページメンションを挿入・遷移し、改名追従とバックリンク往復が成立する", async ({
      page,
    }) => {
      await page.addInitScript((mode) => localStorage.setItem("veylo-theme", mode), theme);
      await createVault(page);
      await waitForEditor(page);

      // Rename welcome page to a distinct target title
      const titleInput = page.getByLabel("ページタイトル");
      await titleInput.fill("設計ガイドライン");
      await titleInput.blur();
      await expect(titleInput).toHaveValue("設計ガイドライン");

      // Create second page and mention the first page via `@`
      await addBlankPage(page);
      await titleInput.fill("スプリント計画");
      await titleInput.blur();

      const editor = await waitForEditor(page);
      await editor.click();
      await page.keyboard.type("@設計");

      const mentionListbox = page.getByRole("listbox", { name: "ページをメンション", exact: true });
      await expect(mentionListbox).toBeVisible();
      await mentionListbox.getByRole("option", { name: /設計ガイドライン/ }).click();
      await expect(mentionListbox).toBeHidden();

      const mentionChip = editor.locator("a.bn-page-mention", { hasText: "設計ガイドライン" });
      await expect(mentionChip).toBeVisible();

      // Click the mention chip to navigate to "設計ガイドライン"
      await mentionChip.click();
      await expect(titleInput).toHaveValue("設計ガイドライン");

      // Backlinks on "設計ガイドライン" show "スプリント計画"
      const backlinks = page.getByTestId("page-backlinks");
      await expect(backlinks).toBeVisible();
      const backlinkAnchor = backlinks.getByRole("link", { name: /スプリント計画/ });
      await expect(backlinkAnchor).toBeVisible();

      // Rename "設計ガイドライン" -> "最新設計ガイド" and navigate back via backlink
      await titleInput.fill("最新設計ガイド");
      await titleInput.blur();
      await backlinkAnchor.click();

      await expect(titleInput).toHaveValue("スプリント計画");
      await expect(editor.locator("a.bn-page-mention")).toContainText("最新設計ガイド");
    });
  });
}

test.describe("モバイルの+ページリンク挿入と44pxタッチ領域", () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

  test("モバイル追加ドックからページリンクを検索挿入でき、メンションとバックリンクが44pxタッチ領域を満たす", async ({
    page,
  }) => {
    await createVault(page);
    await waitForEditor(page);

    const titleInput = page.getByLabel("ページタイトル");
    await titleInput.fill("モバイル参照先");
    await titleInput.blur();

    await addBlankPage(page);
    await titleInput.fill("モバイル参照元");
    await titleInput.blur();

    const editor = await waitForEditor(page);
    await editor.tap();
    const dock = page.getByRole("region", { name: "モバイル編集ツールバー", exact: true });
    await expect(dock).toBeVisible();

    await dock.getByRole("button", { name: "ブロックを追加", exact: true }).tap();
    const insertMenu = page.getByRole("listbox", { name: "ブロックを挿入", exact: true });
    await insertMenu.getByRole("option", { name: /ページリンク/ }).tap();

    const pageSearch = page.getByRole("combobox", { name: "リンク先のページを検索", exact: true });
    await expect(pageSearch).toBeVisible();
    await pageSearch.fill("参照先");
    const pageList = page.getByRole("listbox", { name: "リンク先のページを選択", exact: true });
    const option = pageList.getByRole("option", { name: /モバイル参照先/ });
    const optionBox = await option.boundingBox();
    expect(optionBox?.height ?? 0).toBeGreaterThanOrEqual(43.5);
    await option.tap();

    const mentionChip = editor.locator("a.bn-page-mention", { hasText: "モバイル参照先" });
    await expect(mentionChip).toBeVisible();
    await mentionChip.tap();

    await expect(titleInput).toHaveValue("モバイル参照先");
    const backlinkAnchor = page
      .getByTestId("page-backlinks")
      .getByRole("link", { name: /モバイル参照元/ });
    await expect(backlinkAnchor).toBeVisible();
    const backlinkBox = await backlinkAnchor.boundingBox();
    expect(backlinkBox?.height ?? 0).toBeGreaterThanOrEqual(43.5);
  });
});

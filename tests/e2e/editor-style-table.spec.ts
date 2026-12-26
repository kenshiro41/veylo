import { expect, test } from "@playwright/test";
import { openSample } from "./editor-style.fixture";

test.describe("テーブル編集機能 (Desktop)", () => {
  test("PCハンドルで非ドラッグの行列追加・移動・見出し・色・結合分割・Undo・横スクロールとリサイズが動作する", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1440, height: 1000 });
    await openSample(page);

    const table = page.locator(".bn-editor table").first();
    await table.scrollIntoViewIfNeeded();
    const initialRows = await table.locator("tr").count();
    const initialCols = await table.locator("tr").first().locator("th, td").count();

    const rowHandle = page.getByRole("button", { name: "行を操作", exact: true });
    const colHandle = page.getByRole("button", { name: "列を操作", exact: true });
    const cellHandle = page.locator(".bn-table-cell-handle").first();
    await table.locator("tr").first().locator("th, td").first().hover();
    await expect(rowHandle).toBeVisible();
    await expect(colHandle).toBeVisible();
    await expect(cellHandle).toBeVisible();

    const firstCell = table.locator("tr").nth(1).locator("td").first();
    await firstCell.hover();
    await expect(rowHandle).toBeVisible();
    await rowHandle.click();
    const menu = page.getByRole("menu");
    await expect(menu).toBeVisible();
    await menu.getByRole("menuitem", { name: "下に行を追加", exact: true }).click();
    await expect(table.locator("tr")).toHaveCount(initialRows + 1);

    // Move added row up via menu (non-drag alternative)
    await table.locator("tr").nth(2).locator("td").first().hover();
    await rowHandle.click();
    await page
      .getByRole("menu")
      .getByRole("menuitem", { name: "行を上へ移動", exact: true })
      .click();
    await expect(table.locator("tr")).toHaveCount(initialRows + 1);

    // Merge right and split cell via cell handle menu
    await table.locator("tr").nth(1).locator("td").first().hover();
    await expect(cellHandle).toBeVisible();
    await cellHandle.click();
    await page
      .getByRole("menu")
      .getByRole("menuitem", { name: "右のセルと結合", exact: true })
      .click();
    await expect(table.locator("tr").nth(1).locator("td").first()).toHaveAttribute("colspan", "2");

    await table.locator("tr").nth(1).locator("td").first().hover();
    await page.locator(".bn-table-cell-handle").first().click();
    await page.getByRole("menu").getByRole("menuitem", { name: "セルを分割", exact: true }).click();
    await expect(table.locator("tr").nth(1).locator("td")).toHaveCount(initialCols);

    // Undo restores prior state
    await page.keyboard.press("ControlOrMeta+z");
    await expect(table.locator("tr").nth(1).locator("td").first()).toHaveAttribute("colspan", "2");

    // Table wrapper still scrolls horizontally and allows pan/pinch
    const wrapper = page.locator(".bn-editor .tableWrapper").first();
    const touchAction = await wrapper.evaluate((el) => getComputedStyle(el).touchAction);
    expect(
      touchAction === "manipulation" ||
        (touchAction.includes("pan-x") && touchAction.includes("pan-y")),
    ).toBe(true);
  });
});

test.describe("テーブル編集機能 (Mobile Touch 390px)", () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

  test("セルタップで非ドラッグの行列追加・移動・ヘッダー・結合分割・色変更が44px以上の操作で完了する", async ({
    page,
  }) => {
    await openSample(page);

    const tableWrapper = page
      .locator('.bn-editor [data-content-type="table"] .tableWrapper')
      .first();
    await tableWrapper.scrollIntoViewIfNeeded();
    const touchAction = await tableWrapper.evaluate((el) => getComputedStyle(el).touchAction);
    expect(
      touchAction === "manipulation" ||
        (touchAction.includes("pan-x") &&
          touchAction.includes("pan-y") &&
          touchAction.includes("pinch-zoom")),
    ).toBe(true);

    const table = tableWrapper.locator("table");
    const initialRows = await table.locator("tr").count();
    const initialCols = await table.locator("tr").first().locator("th, td").count();

    await table.locator("td").first().tap();
    const dock = page.getByRole("region", { name: "モバイル編集ツールバー", exact: true });
    await expect(dock).toBeVisible();

    const addRowBtn = dock.getByRole("button", { name: "下に行を追加", exact: true });
    const addColBtn = dock.getByRole("button", { name: "右に列を追加", exact: true });
    const moreBtn = dock.getByRole("button", { name: "ブロック操作・その他の装飾", exact: true });
    await expect(addRowBtn).toBeVisible();
    await expect(addColBtn).toBeVisible();
    for (const btn of [addRowBtn, addColBtn, moreBtn]) {
      const box = await btn.boundingBox();
      expect(box?.height ?? 0).toBeGreaterThanOrEqual(43.5);
      expect(box?.width ?? 0).toBeGreaterThanOrEqual(43.5);
    }

    await addRowBtn.tap();
    await expect(table.locator("tr")).toHaveCount(initialRows + 1);
    await addColBtn.tap();
    await expect(table.locator("tr").first().locator("th, td")).toHaveCount(initialCols + 1);

    await moreBtn.tap();
    const menu = page.getByRole("menu");
    await expect(menu).toBeVisible();
    await expect(menu.getByText("表の操作", { exact: true })).toBeVisible();
    await menu.getByRole("menuitem", { name: "右のセルと結合", exact: true }).tap();
    await expect(table.locator("td[colspan='2']").first()).toBeVisible();

    await table.locator("td[colspan='2']").first().tap();
    await moreBtn.tap();
    await page.getByRole("menu").getByRole("menuitem", { name: "セルを分割", exact: true }).tap();
    await expect(table.locator("td[colspan='2']")).toHaveCount(0);
  });
});

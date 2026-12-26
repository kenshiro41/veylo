import { expect, test } from "@playwright/test";
import { createVault } from "../fixtures/browser/veylo.fixture";

test("エディタのブロックメニューで斜め移動時に色サブメニューを維持し、直移動・Esc・外側クリックで閉じられる", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await createVault(page);

  const editor = page.locator(".bn-editor");
  const firstParagraph = editor.locator(".bn-block-content").first();
  await firstParagraph.click();
  await page.keyboard.insertText("Safe Triangle テスト");

  const openColorSubmenu = async () => {
    await page.mouse.move(0, 0);
    await firstParagraph.hover({ position: { x: 40, y: 12 } });
    const dragHandle = page.getByRole("button", { name: "ブロックメニュー", exact: true });
    await expect(dragHandle).toBeVisible();
    await dragHandle.click();
    const deleteItem = page.getByRole("menuitem", { name: "削除", exact: true });
    const colorItem = page.getByRole("menuitem", { name: "色を変更", exact: true });
    await expect(deleteItem).toBeVisible();
    await expect(colorItem).toBeVisible();
    const colorBox = await colorItem.boundingBox();
    const deleteBox = await deleteItem.boundingBox();
    if (!colorBox || !deleteBox) throw new Error("Missing menu item bounds");
    await page.mouse.move(colorBox.x + 24, colorBox.y + colorBox.height / 2);
    const blueText = page.getByRole("menuitem", { name: "A 青", exact: true }).first();
    await expect(blueText).toBeVisible();
    return { colorBox, deleteBox, blueText };
  };

  // Diagonal move from Color across Delete toward the top of the color submenu keeps it open
  const first = await openColorSubmenu();
  const blueBox = await first.blueText.boundingBox();
  if (!blueBox) throw new Error("Missing color submenu bounds");
  await page.mouse.move(blueBox.x + blueBox.width / 2, first.deleteBox.y + 8, { steps: 10 });
  await expect(first.blueText).toBeVisible();
  await first.blueText.click();
  await expect(page.getByRole("menu")).toHaveCount(0);

  // Straight upward move from Color onto Delete closes the color submenu
  const second = await openColorSubmenu();
  await page.mouse.move(second.colorBox.x + 24, second.deleteBox.y + second.deleteBox.height / 2, {
    steps: 4,
  });
  await expect(second.blueText).toBeHidden();

  // Escape closes all menus cleanly
  await page.keyboard.press("Escape");
  await expect(page.getByRole("menu")).toHaveCount(0);

  // Outside click closes open menu and submenu cleanly
  const third = await openColorSubmenu();
  await expect(third.blueText).toBeVisible();
  await page.mouse.click(1000, 120);
  await expect(page.getByRole("menu")).toHaveCount(0);

  // Pausing over Delete in the corridor closes the submenu after the 150ms rest timer
  const fourth = await openColorSubmenu();
  await page.mouse.move(fourth.deleteBox.x + fourth.deleteBox.width - 8, fourth.deleteBox.y + 8, {
    steps: 6,
  });
  await expect(fourth.blueText).toBeHidden();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("menu")).toHaveCount(0);

  // Escape during active transit closes all menus cleanly
  const fifth = await openColorSubmenu();
  await page.mouse.move(fifth.deleteBox.x + fifth.deleteBox.width - 8, fifth.deleteBox.y + 8, {
    steps: 6,
  });
  await page.keyboard.press("Escape");
  await expect(page.getByRole("menu")).toHaveCount(0);
});

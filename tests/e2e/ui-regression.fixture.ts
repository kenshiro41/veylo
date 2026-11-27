import { expect, type Page } from "@playwright/test";

export async function openSettings(page: Page) {
  const menu = page.getByRole("button", { name: "メニュー", exact: true });
  if (await menu.isVisible()) await menu.click();
  await page.getByRole("button", { name: "設定とセキュリティ", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "設定とセキュリティ" });
  await expect(dialog).toBeVisible();
  return dialog;
}

export async function waitForEditor(page: Page) {
  const editor = page.getByLabel("ページ本文", { exact: true });
  await expect(editor).toBeVisible();
  return editor;
}

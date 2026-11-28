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

export async function prepareSavedSample(page: Page, mobile: boolean) {
  const menu = page.getByRole("button", { name: "メニュー", exact: true });
  if (mobile) {
    const closeMenu = page.getByRole("button", { name: "メニューを閉じる", exact: true });
    if (await closeMenu.isVisible()) await closeMenu.click();
    await expect(menu).toHaveAttribute("aria-expanded", "false");
    await expect(page.getByRole("main")).toBeVisible();
  }
  const title = page.getByLabel("ページタイトル");
  const sample = "デザイン検証用メモ";
  const status = page.getByRole("main").getByRole("button", {
    name: mobile
      ? /^同期ステータス（(?:この端末に保存|[1-9]\d*件の未同期)）$/u
      : /^(?:この端末に保存|[1-9]\d*件の未同期)$/u,
  });
  await waitForEditor(page);
  await expect(status).toBeVisible();
  await title.fill(sample);
  await title.blur();
  await expect(title).toHaveValue(sample);
  await expect(page.getByRole("main").getByText(sample, { exact: true })).toBeVisible();
  await expect(status).toBeVisible();
  await expect(page.getByRole("alert")).toHaveCount(0);
  await expect(title).toBeEditable();
  await title.click({ trial: true });
  if (mobile) await expect(menu).toHaveAttribute("aria-expanded", "false");
}

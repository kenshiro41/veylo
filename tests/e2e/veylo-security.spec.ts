import { Buffer } from "node:buffer";
import { test, expect } from "@playwright/test";
import { registerFixtureHooks, master, createVault, api, chooseLocalVault } from "./veylo.fixture";
registerFixtureHooks();
test("API は未認証・不正 Origin・不正 JSON を拒否する", async ({ page }) => {
  await page.goto("/");
  expect((await api(page, "/keys")).status).toBe(403);
  expect((await api(page, "/turnstile/verify", { token: "XXXX.DUMMY.TOKEN.XXXX" })).status).toBe(
    200,
  );
  expect((await api(page, "/keys")).status).toBe(401);
  const bad = await page.request.post("/api/auth/register/options", {
    headers: {
      Origin: new URL(page.url()).origin,
      "Content-Type": "application/json",
      "X-Veylo-Request": "1",
    },
    data: "{bad json",
  });
  expect(bad.status()).toBe(400);
  const csrf = await page.request.post("/api/auth/register/options", {
    headers: {
      Origin: "https://evil.example",
      "Content-Type": "application/json",
      "X-Veylo-Request": "1",
    },
    data: {},
  });
  expect(csrf.status()).toBe(403);
  expect((await api(page, "/auth/register/options", { bundleId: "bad-id" })).status).toBe(400);
});
test("エラートーストはモーダルの上に表示され、モーダルを閉じずに操作できる", async ({ page }) => {
  await page.goto("/");
  await chooseLocalVault(page);
  await page.getByLabel("マスターパスワード", { exact: true }).fill(master);
  await page.getByLabel("マスターパスワード（確認）").fill("different master password");
  await page.getByRole("button", { name: "保管庫をつくる", exact: true }).click();
  const toast = page.getByRole("alert");
  const expectToastInFront = async () => {
    await expect(toast).toBeVisible();
    await expect
      .poll(() =>
        toast.evaluate((element) => {
          const rect = element.getBoundingClientRect();
          return (
            element.matches(":popover-open") &&
            element.contains(
              document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2),
            )
          );
        }),
      )
      .toBe(true);
  };
  await expect(toast).toContainText("パスワードが一致しません");
  await expectToastInFront();
  await page.getByRole("button", { name: "戻る", exact: true }).click();
  await page.getByText("別の方法を使用", { exact: true }).click();
  await page.getByRole("button", { name: "暗号化バックアップから復元", exact: true }).click();
  const modal = page.getByRole("dialog");
  await expect(modal).toBeVisible();
  await expectToastInFront();
  await page.getByRole("button", { name: "エラーを閉じる", exact: true }).click();
  await expect(toast).toHaveCount(0);
  await expect(modal).toBeVisible();
  await page.getByLabel("バックアップファイル").setInputFiles({
    name: "invalid.veylo",
    mimeType: "application/json",
    buffer: Buffer.from("{invalid json"),
  });
  await modal.getByLabel("マスターパスワード", { exact: true }).fill(master);
  await page.getByRole("button", { name: "検証して復元", exact: true }).click();
  await expectToastInFront();
  await page.setViewportSize({ width: 390, height: 844 });
  await expectToastInFront();
  const dismiss = page.getByRole("button", { name: "エラーを閉じる", exact: true });
  await dismiss.focus();
  await expect(dismiss).toBeFocused();
  await page.getByRole("button", { name: "閉じる", exact: true }).click();
  await expect(modal).toHaveCount(0);
  await expectToastInFront();
  await dismiss.click();
  await expect(toast).toHaveCount(0);
});
test("マスターパスワード変更と復旧キーによる解除", async ({ page }) => {
  const recovery = await createVault(page);
  await page.getByRole("button", { name: "設定とセキュリティ", exact: true }).click();
  await page.getByRole("button", { name: "セキュリティと復旧", exact: true }).click();
  await page.getByLabel("現在のマスターパスワード", { exact: true }).fill(master);
  await page
    .getByLabel("新しいマスターパスワード（12文字以上）")
    .fill("updated very private password");
  await page.getByRole("button", { name: "パスワードを変更", exact: true }).click();
  await expect(
    page.getByRole("status").filter({ hasText: "パスワードを変更しました" }),
  ).toBeVisible();
  await page.getByRole("button", { name: "閉じる", exact: true }).click();
  await page.getByRole("button", { name: "ロック", exact: true }).click();
  await page.getByText("別の方法を使用", { exact: true }).click();
  await page.getByRole("button", { name: "アクセスを回復する", exact: true }).click();
  await page.getByLabel("復旧キー", { exact: true }).fill(recovery);
  await page.getByRole("button", { name: "保管庫を解除", exact: true }).click();
  await expect(page.getByLabel("ページタイトル")).toHaveValue("使い方");
  await page.getByRole("button", { name: "設定とセキュリティ", exact: true }).click();
  await page.getByRole("button", { name: "セキュリティと復旧", exact: true }).click();
  await page.getByText("詳細設定", { exact: true }).click();
  await page
    .getByRole("dialog")
    .getByLabel("マスターパスワード", { exact: true })
    .fill("updated very private password");
  await page.getByRole("dialog").getByLabel("復旧キー", { exact: true }).fill(recovery);
  await page.getByRole("button", { name: "メモの鍵を更新", exact: true }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page.getByLabel("ページタイトル")).toHaveValue("使い方");
});
test("狭い画面とダークモード", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await createVault(page);
  await page.getByRole("button", { name: "メニュー", exact: true }).click();
  await page.getByRole("button", { name: "テーマ切り替え" }).click();
  await expect(page.locator(".app")).toHaveClass(/dark/);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await expect(page.getByRole("button", { name: "設定とセキュリティ", exact: true })).toBeVisible();
});
test("5分間の無操作で保管庫をロックする", async ({ page }) => {
  await page.clock.install();
  await createVault(page);
  await page.clock.fastForward(301000);
  await expect(page.getByRole("heading", { name: "保管庫を開く", exact: true })).toBeVisible();
  await expect(page.getByLabel("ページタイトル")).toHaveCount(0);
});
test("同じブラウザの複数タブから保管庫を上書きしない", async ({ page, context }) => {
  await createVault(page);
  const second = await context.newPage();
  await second.goto("/");
  await second.getByLabel("マスターパスワード", { exact: true }).fill(master);
  await second.getByRole("button", { name: "保管庫を解除", exact: true }).click();
  await expect(second.getByRole("alert")).toContainText("別のタブで保管庫が開いています");
  await page.getByRole("button", { name: "ロック", exact: true }).click();
  await second.getByRole("button", { name: "保管庫を解除", exact: true }).click();
  await expect(second.getByLabel("ページタイトル")).toHaveValue("使い方");
  await second.close();
});

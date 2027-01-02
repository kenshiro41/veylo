import { Buffer } from "node:buffer";
import { test, expect } from "@playwright/test";
import {
  registerFixtureHooks,
  createVault,
  api,
  apiHeaders,
  chooseLocalVault,
  passkey,
  unlockPasskey,
  unlockWithRecovery,
} from "../fixtures/browser/veylo.fixture";
registerFixtureHooks();
test("API は未認証・不正 Origin・不正 JSON を拒否する", async ({ page }) => {
  await page.goto("/");
  expect((await api(page, "/keys")).status).toBe(403);
  expect((await api(page, "/turnstile/verify", { token: "XXXX.DUMMY.TOKEN.XXXX" })).status).toBe(
    200,
  );
  expect((await api(page, "/keys")).status).toBe(401);
  const bad = await page.request.post("/api/auth/register/options", {
    headers: apiHeaders({
      Origin: new URL(page.url()).origin,
      "Content-Type": "application/json",
      "X-Veylo-Request": "1",
    }),
    data: "{bad json",
  });
  expect(bad.status()).toBe(400);
  const csrf = await page.request.post("/api/auth/register/options", {
    headers: apiHeaders({
      Origin: "https://evil.example",
      "Content-Type": "application/json",
      "X-Veylo-Request": "1",
    }),
    data: {},
  });
  expect(csrf.status()).toBe(403);
  expect((await api(page, "/auth/register/options", { bundleId: "bad-id" })).status).toBe(400);
});
test("エラートーストはモーダルの上に表示され、モーダルを閉じずに操作できる", async ({ page }) => {
  await page.goto("/");
  await chooseLocalVault(page);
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
  await page.getByRole("button", { name: "閉じる", exact: true }).click();
  await page.getByRole("button", { name: "戻る", exact: true }).click();
  await page.getByText("別の方法を使用", { exact: true }).click();
  await page.getByRole("button", { name: "暗号化バックアップから復元", exact: true }).click();
  const modal = page.getByRole("dialog");
  await expect(modal).toBeVisible();
  await page.getByLabel("バックアップファイル").setInputFiles({
    name: "invalid.veylo",
    mimeType: "application/json",
    buffer: Buffer.from("{invalid json"),
  });
  await modal.getByLabel("復旧キー", { exact: true }).fill("A".repeat(43));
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
test("ローカルパスキー管理・復旧キー解除・メモの鍵更新", async ({ page }) => {
  const recovery = await createVault(page);
  await passkey(page, true);
  await page.getByRole("button", { name: "設定とセキュリティ", exact: true }).click();
  await page.getByRole("tab", { name: "アカウントと端末", exact: true }).click();
  await page.getByText("この端末のパスキーを管理", { exact: true }).click();
  await page.getByText("パスキーに名前を付ける（任意）", { exact: true }).click();
  await page.getByLabel("パスキー名（任意）", { exact: true }).fill("予備のパスキー");
  await page.getByLabel("復旧キー（パスキー紛失後の再登録時のみ）", { exact: true }).fill(recovery);
  await page.getByRole("button", { name: "予備のパスキーを登録", exact: true }).click();
  await expect(page.getByText("予備のパスキーを登録しました", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "登録済みパスキーを表示", exact: true }).click();
  await expect(
    page.getByText("予備のパスキー · オフライン解除に対応", { exact: true }),
  ).toBeVisible();
  await page.getByRole("button", { name: "閉じる", exact: true }).click();
  await page.getByRole("button", { name: "ロック", exact: true }).click();
  await unlockPasskey(page);
  await expect(page.getByLabel("ページタイトル")).toHaveValue("使い方");
  await page.getByRole("button", { name: "ロック", exact: true }).click();
  await unlockWithRecovery(page, recovery);
  await expect(page.getByLabel("ページタイトル")).toHaveValue("使い方");
  await page.getByRole("button", { name: "設定とセキュリティ", exact: true }).click();
  await page.getByRole("tab", { name: "セキュリティと復旧", exact: true }).click();
  await page.getByText("暗号鍵の更新", { exact: true }).click();
  await page.getByRole("dialog").getByLabel("復旧キー", { exact: true }).fill(recovery);
  await page.getByRole("button", { name: "個人保管庫の鍵を更新", exact: true }).click();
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
  await expect(
    page.getByRole("heading", { name: "保管庫のロックを解除", exact: true }),
  ).toBeVisible();
  await expect(page.getByLabel("ページタイトル")).toHaveCount(0);
});
test("同じブラウザの複数タブから保管庫を上書きしない", async ({ page, context }) => {
  const recovery = await createVault(page);
  const second = await context.newPage();
  await second.goto("/");
  await unlockWithRecovery(second, recovery);
  await expect(second.getByRole("alert")).toContainText(
    "保管庫のロックが保持されているため解除できません",
  );
  await page.getByRole("button", { name: "ロック", exact: true }).click();
  await second.getByRole("button", { name: "保管庫を解除", exact: true }).click();
  await expect(second.getByLabel("ページタイトル")).toHaveValue("使い方");
  const third = await context.newPage();
  await third.goto("/");
  await unlockWithRecovery(third, recovery);
  await expect(third.getByRole("alert")).toContainText(
    "保管庫のロックが保持されているため解除できません",
  );
  await second.close();
  await third.getByRole("button", { name: "保管庫を解除", exact: true }).click();
  await expect(third.getByLabel("ページタイトル")).toHaveValue("使い方");
  await third.reload();
  await unlockWithRecovery(third, recovery);
  await expect(third.getByLabel("ページタイトル")).toHaveValue("使い方");
  await third.close();
});

import { test, expect } from "@playwright/test";
import { registerFixtureHooks, master, createVault, passkey, register } from "./veylo.fixture";
registerFixtureHooks();
test("初期ロック画面で自動フォーカスせず、キーボード操作と画面遷移時のフォーカスを維持する", async ({
  page,
}) => {
  await createVault(page);
  await page.getByRole("button", { name: "ロック", exact: true }).click();
  await page.reload();
  const heading = page.getByRole("heading", { name: "保管庫を開く", exact: true });
  const password = page.getByLabel("マスターパスワード", { exact: true });
  await expect(heading).toBeVisible();
  await expect(heading).not.toBeFocused();
  await expect(password).not.toBeFocused();
  await expect(page.getByRole("button", { name: "保管庫を解除", exact: true })).not.toBeFocused();
  await page.keyboard.press("Tab");
  await expect(password).toBeFocused();
  expect(await password.evaluate((input) => input.matches(":focus-visible"))).toBe(true);
  await page.getByText("別の方法を使用", { exact: true }).click();
  await page.getByRole("button", { name: "アクセスを回復する", exact: true }).click();
  await expect(page.getByRole("heading", { name: "アクセスを回復する", exact: true })).toBeFocused();
  await page.getByRole("button", { name: "戻る", exact: true }).click();
  await expect(heading).toBeFocused();
});
test("ページURLを履歴に積み、戻る・進む・再読込で本文とロックを維持する", async ({ page }) => {
  await createVault(page);
  const firstURL = page.url();
  expect(new URL(firstURL).pathname).toMatch(/^\/[0-9a-f-]{36}\/pages\/[0-9a-f-]{36}$/);
  await page.getByLabel("ページタイトル").fill("最初のページ");
  await page.getByRole("button", { name: "ページを追加", exact: true }).click();
  await expect(page.getByLabel("ページタイトル")).toHaveValue("無題のページ");
  await page.getByLabel("ページタイトル").fill("次のページ");
  const secondURL = page.url();
  expect(secondURL).not.toBe(firstURL);
  await page.locator(".bn-editor").click();
  await page.keyboard.type("saved before browser back");
  await page.getByRole("button", { name: "削除", exact: true }).click();
  await expect(page.getByRole("dialog", { name: "このページを削除しますか？" })).toBeVisible();
  await page.goBack();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page).toHaveURL(firstURL);
  await expect(page.getByLabel("ページタイトル")).toHaveValue("最初のページ");
  await page.goForward();
  await expect(page).toHaveURL(secondURL);
  await expect(page.getByLabel("ページタイトル")).toHaveValue("次のページ");
  await expect(page.locator(".bn-editor")).toContainText("saved before browser back");
  const length = await page.evaluate(() => history.length);
  await page
    .getByRole("navigation", { name: "ページ一覧" })
    .getByRole("button", { name: /次のページ/ })
    .click();
  expect(await page.evaluate(() => history.length)).toBe(length);
  await page.getByRole("button", { name: "ロック", exact: true }).click();
  await page.reload();
  await expect(page).toHaveURL(secondURL);
  await expect(page.getByRole("heading", { name: "保管庫を開く", exact: true })).toBeVisible();
  await expect(page.getByText("saved before browser back")).toHaveCount(0);
  await page.getByLabel("マスターパスワード", { exact: true }).fill(master);
  await page.getByRole("button", { name: "保管庫を解除", exact: true }).click();
  await expect(page.getByLabel("ページタイトル")).toHaveValue("次のページ");
  await expect(page.locator(".bn-editor")).toContainText("saved before browser back");
  await page.getByRole("button", { name: "ロック", exact: true }).click();
  await page.goto(firstURL);
  await page.getByLabel("マスターパスワード", { exact: true }).fill(master);
  await page.getByRole("button", { name: "保管庫を解除", exact: true }).click();
  await expect(page.getByLabel("ページタイトル")).toHaveValue("最初のページ");
});
test("不正・存在しない・権限のないページURLは別のメモを表示しない", async ({ page }) => {
  await createVault(page);
  const original = new URL(page.url());
  const [, workspaceId, , pageId] = original.pathname.split("/");
  for (const path of [
    `/${crypto.randomUUID()}/pages/${pageId}`,
    `/${workspaceId}/pages/${crypto.randomUUID()}`,
    `/${workspaceId}/pages/invalid-id`,
  ]) {
    await page.getByRole("button", { name: "ロック", exact: true }).click();
    await page.goto(path);
    await page.getByLabel("マスターパスワード", { exact: true }).fill(master);
    await page.getByRole("button", { name: "保管庫を解除", exact: true }).click();
    await expect(
      page.getByRole("heading", { name: "ページを開けません", exact: true }),
    ).toBeVisible();
    await expect(page.getByLabel("ページタイトル")).toHaveCount(0);
    await expect(page.locator(".bn-editor")).toHaveCount(0);
  }
  await page
    .getByRole("navigation", { name: "ページ一覧" })
    .getByRole("button", { name: /使い方/ })
    .click();
  await expect(page).toHaveURL(original.href);
  await expect(page.getByLabel("ページタイトル")).toHaveValue("使い方");
});
test("Turnstileは未認証の認証・匿名APIを保護しつつ、有効なセッションの通常APIは妨げない", async ({
  page,
  context,
  baseURL,
}) => {
  for (const path of ["/auth/login/options", "/auth/register/verify", "/sync"]) {
    const response = await page.request.post(`/api${path}`, {
      data: {},
      headers: { Origin: new URL("/", baseURL).origin, "X-Veylo-Request": "1" },
    });
    expect(response.status()).toBe(403);
    expect(await response.json()).toMatchObject({ error: "TURNSTILE_REQUIRED" });
  }
  const recovery = await createVault(page);
  await passkey(page);
  expect((await register(page, recovery)).status()).toBe(200);
  const human = (await context.cookies()).find((cookie) => cookie.name === "veylo_human");
  expect(human).toMatchObject({ httpOnly: true, sameSite: "Strict", path: "/" });
  await context.clearCookies({ name: "veylo_human" });
  expect((await page.request.get("/api/me")).status()).toBe(200);
  expect((await page.request.get("/api/keys")).status()).toBe(200);
  const loginBlocked = await page.request.post("/api/auth/login/options", {
    data: {},
    headers: { Origin: new URL("/", baseURL).origin, "X-Veylo-Request": "1" },
  });
  expect(loginBlocked.status()).toBe(403);
  expect(await loginBlocked.json()).toMatchObject({ error: "TURNSTILE_REQUIRED" });
});

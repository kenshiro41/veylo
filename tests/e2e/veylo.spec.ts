import { test, expect } from "@playwright/test";
import {
  registerFixtureHooks,
  apiHeaders,
  createVault,
  passkey,
  register,
  unlockPasskey,
} from "../fixtures/browser/veylo.fixture";
registerFixtureHooks();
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
  const editor = page.getByRole("textbox", { name: "ページ本文", exact: true });
  await editor.click();
  await page.keyboard.type("[] ");
  const empty = editor.getByRole("checkbox", { name: "空のチェック項目", exact: true });
  await expect(empty).toBeVisible();
  await page.keyboard.type("saved before browser back");
  const originalTask = editor.getByRole("checkbox", {
    name: "saved before browser back",
    exact: true,
  });
  await expect(originalTask).not.toBeChecked();
  await page.keyboard.type(" and reload");
  const task = editor.getByRole("checkbox", {
    name: "saved before browser back and reload",
    exact: true,
  });
  await expect(task).toBeVisible();
  await expect(originalTask).toHaveCount(0);
  await page.keyboard.press("End");
  await page.keyboard.press("Enter");
  await expect(empty).toBeVisible();
  await page.keyboard.type("temporary task");
  await expect(editor.getByRole("checkbox", { name: "temporary task", exact: true })).toBeVisible();
  await page.keyboard.press("Home");
  await page.keyboard.press("Shift+End");
  await expect.poll(() => page.evaluate(() => getSelection()?.toString())).toBe("temporary task");
  await expect(page.locator(".bn-formatting-toolbar")).toBeVisible();
  await page.keyboard.press("Backspace");
  await expect(empty).toBeVisible();
  await page.keyboard.press("Enter");
  await expect(editor.getByRole("checkbox")).toHaveCount(1);
  await task.check();
  await expect(task).toBeChecked();
  await page.getByRole("button", { name: "ゴミ箱へ移動", exact: true }).click();
  await expect(
    page.getByRole("dialog", { name: "このページをゴミ箱へ移動しますか？" }),
  ).toBeVisible();
  await page.goBack();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page).toHaveURL(firstURL);
  await expect(page.getByLabel("ページタイトル")).toHaveValue("最初のページ");
  await page.goForward();
  await expect(page).toHaveURL(secondURL);
  await expect(page.getByLabel("ページタイトル")).toHaveValue("次のページ");
  await expect(task).toBeChecked();
  await expect(editor.getByRole("checkbox")).toHaveCount(1);
  const length = await page.evaluate(() => history.length);
  await page
    .getByRole("navigation", { name: "ページ一覧" })
    .getByRole("button", { name: /次のページ/ })
    .click();
  expect(await page.evaluate(() => history.length)).toBe(length);
  await page.getByRole("button", { name: "ロック", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "保管庫のロックを解除", exact: true }),
  ).toBeVisible();
  await expect(page.getByText("saved before browser back")).toHaveCount(0);
  await page.reload();
  await expect(page).toHaveURL(secondURL);
  await expect(
    page.getByRole("heading", { name: "保管庫のロックを解除", exact: true }),
  ).toBeVisible();
  await expect(page.getByText("saved before browser back")).toHaveCount(0);
  await expect(task).toHaveCount(0);
  await unlockPasskey(page);
  await expect(page.getByLabel("ページタイトル")).toHaveValue("次のページ");
  await expect(task).toBeChecked();
  await expect(editor.getByRole("checkbox")).toHaveCount(1);
  await page.getByRole("button", { name: "ロック", exact: true }).click();
  await page.goto(firstURL);
  await unlockPasskey(page);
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
    await unlockPasskey(page);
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
      headers: apiHeaders({ Origin: new URL("/", baseURL).origin, "X-Veylo-Request": "1" }),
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
  expect((await page.request.get("/api/me", { headers: apiHeaders() })).status()).toBe(200);
  expect((await page.request.get("/api/keys", { headers: apiHeaders() })).status()).toBe(200);
  const loginBlocked = await page.request.post("/api/auth/login/options", {
    data: {},
    headers: apiHeaders({ Origin: new URL("/", baseURL).origin, "X-Veylo-Request": "1" }),
  });
  expect(loginBlocked.status()).toBe(403);
  expect(await loginBlocked.json()).toMatchObject({ error: "TURNSTILE_REQUIRED" });
});

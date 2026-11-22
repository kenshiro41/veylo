import { test, expect, type Page } from "@playwright/test";
import { api, createVault, master, passkey, register, registerFixtureHooks } from "./veylo.fixture";
import { humanCookie } from "../fixtures/human";
import { recordSchema } from "../../packages/shared/src/index";

registerFixtureHooks();

async function verifyHumanForLocalTest(page: Page) {
  // The local Worker uses Cloudflare's published development key. Exercise its signed-cookie check without the external widget.
  const cookie = await humanCookie("1x0000000000000000000000000000000AA", false);
  await page.context().addCookies([
    {
      name: "veylo_human",
      value: cookie.slice(cookie.indexOf("=") + 1),
      url: new URL("/", page.url()).href,
      httpOnly: true,
    },
  ]);
}

async function createWorkspace(page: Page, name: string) {
  await page.getByRole("button", { name: "ワークスペースの設定", exact: true }).click();
  await page.getByLabel("新しいワークスペース名").fill(name);
  const created = page.waitForResponse(
    (response) =>
      response.url().endsWith("/api/workspaces") && response.request().method() === "POST",
  );
  await page.getByRole("button", { name: "ワークスペースを作成", exact: true }).click();
  expect((await created).status()).toBe(201);
  await expect(page.locator(".workspace-select button")).toHaveText(name);
  await page.getByRole("button", { name: "閉じる", exact: true }).click();
}

test("another open tab can create a workspace after passkey login and sees logout", async ({
  page,
  context,
}) => {
  await createVault(page);
  await passkey(page);
  await verifyHumanForLocalTest(page);
  await register(page);
  expect((await api(page, "/logout", {})).status).toBe(200);
  await page.reload();
  const second = await context.newPage();
  await second.goto("/");
  await second.getByText("別の方法を使用", { exact: true }).click();
  await page.getByText("別の方法を使用", { exact: true }).click();
  await expect(
    second.getByRole("button", { name: "パスキーでログイン", exact: true }),
  ).toBeVisible();
  await verifyHumanForLocalTest(page);
  expect(await api(second, "/workspaces", {})).toEqual({
    status: 401,
    body: { error: "AUTH_REQUIRED" },
  });
  await page.getByRole("button", { name: "パスキーでログイン", exact: true }).click();
  await expect(second.getByRole("button", { name: "セッションを終了", exact: true })).toBeVisible();
  await second.getByLabel("マスターパスワード", { exact: true }).fill(master);
  await second.getByRole("button", { name: "保管庫を解除", exact: true }).click();
  await createWorkspace(second, "パスキーで接続したワークスペース");
  await page.getByRole("button", { name: "セッションを終了", exact: true }).click();
  await expect(second.getByText("この端末に保存", { exact: true }).first()).toBeVisible();
  expect((await api(second, "/me")).status).toBe(401);
  await second.close();
});

test("requires a valid authenticator assertion and can log in with a spare passkey", async ({
  page,
}) => {
  await createVault(page);
  await verifyHumanForLocalTest(page);
  const original = await passkey(page);
  await register(page);
  await page.route(
    "**/api/auth/passkeys/options",
    async (route) => {
      await original.cdp.send("WebAuthn.removeVirtualAuthenticator", {
        authenticatorId: original.authenticatorId,
      });
      await original.cdp.send("WebAuthn.addVirtualAuthenticator", {
        options: {
          protocol: "ctap2",
          transport: "internal",
          hasResidentKey: true,
          hasUserVerification: true,
          isUserVerified: true,
          automaticPresenceSimulation: true,
        },
      });
      await route.continue();
    },
    { times: 1 },
  );
  await openDeviceSettings(page);
  await page.getByText("パスキーを管理", { exact: true }).click();
  await page.getByRole("button", { name: "予備のパスキーを登録", exact: true }).click();
  await expect(page.getByText("予備のパスキーを登録しました", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "セッションを終了", exact: true }).click();
  await verifyHumanForLocalTest(page);
  await openDeviceSettings(page);
  const login = page.getByRole("button", { name: "パスキーでログイン", exact: true });
  await page.route(
    "**/api/auth/login/verify",
    async (route) => {
      const payload = recordSchema.parse(route.request().postDataJSON());
      const outer = recordSchema.parse(payload.response);
      const inner = { ...recordSchema.parse(outer.response), signature: "AAAA" };
      await route.continue({
        postData: JSON.stringify({ ...payload, response: { ...outer, response: inner } }),
      });
    },
    { times: 1 },
  );
  await login.click();
  await expect(page.getByRole("alert")).toContainText("パスキーを確認できませんでした");
  expect((await api(page, "/me")).status).toBe(401);
  await login.click();
  await expect(page.getByRole("button", { name: "今すぐ同期", exact: true })).toBeVisible();
});

async function openDeviceSettings(page: Page) {
  await page.getByRole("button", { name: "設定とセキュリティ", exact: true }).click();
  await page.getByRole("button", { name: "アカウントと端末", exact: true }).click();
}

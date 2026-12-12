import {
  test,
  expect,
  type Browser,
  type BrowserContext,
  type Page,
  type WebSocketRoute,
} from "@playwright/test";
import * as v from "valibot";
import type * as VaultClient from "@/application/vault.client";
import { mutationSchema, pullSchema, recordSchema } from "../../packages/shared/src/index";
import {
  api,
  createVault,
  newClientContext,
  passkey,
  register,
  registerFixtureHooks,
  runSyncStatusAction,
} from "../fixtures/browser/veylo.fixture";
import { humanCookie } from "../fixtures/human";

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
  await page.getByRole("button", { name: /^ワークスペースを切り替え / }).click();
  await page.getByRole("button", { name: "ワークスペースの設定", exact: true }).click();
  await page.getByLabel("新しいワークスペース名").fill(name);
  const created = page.waitForResponse(
    (response) =>
      response.url().endsWith("/api/workspaces") && response.request().method() === "POST",
  );
  await page.getByRole("button", { name: "ワークスペースを作成", exact: true }).click();
  expect((await created).status()).toBe(201);
  await expect(page.locator('button[aria-label^="ワークスペースを切り替え"]')).toHaveText(name);
  await page.getByRole("button", { name: "閉じる", exact: true }).click();
}

async function copyPasskey(
  source: Awaited<ReturnType<typeof passkey>>,
  destination: Awaited<ReturnType<typeof passkey>>,
) {
  const { credentials } = await source.cdp.send("WebAuthn.getCredentials", {
    authenticatorId: source.authenticatorId,
  });
  await destination.cdp.send("WebAuthn.clearCredentials", {
    authenticatorId: destination.authenticatorId,
  });
  for (const credential of credentials) {
    await destination.cdp.send("WebAuthn.addCredential", {
      authenticatorId: destination.authenticatorId,
      credential,
    });
  }
}

async function sharePasskey(source: Awaited<ReturnType<typeof passkey>>, targetPage: Page) {
  const target = await passkey(targetPage);
  await copyPasskey(source, target);
  return target;
}

test("another open tab can create a workspace after passkey login and sees logout", async ({
  page,
  context,
}) => {
  const recovery = await createVault(page);
  const auth = await passkey(page);
  await verifyHumanForLocalTest(page);
  await register(page, recovery);
  expect((await api(page, "/logout", {})).status).toBe(200);
  await page.reload();
  const second = await context.newPage();
  await second.goto("/");
  await expect(second.getByRole("heading", { name: "保管庫にログイン" })).toBeVisible();
  await verifyHumanForLocalTest(page);
  expect(await api(second, "/workspaces", {})).toEqual({
    status: 401,
    body: { error: "AUTH_REQUIRED" },
  });
  await page.getByRole("button", { name: "パスキーで開く", exact: true }).click();
  await expect(page.getByLabel("ページタイトル")).toHaveValue("使い方");
  await expect(second.getByRole("heading", { name: "保管庫のロックを解除" })).toBeVisible();
  await sharePasskey(auth, second);
  await page.getByRole("button", { name: "ロック", exact: true }).click();
  await second.getByRole("button", { name: "パスキーで開く", exact: true }).click();
  await createWorkspace(second, "パスキーで接続したワークスペース");
  await expect(second.getByTestId("sync-status-button")).toHaveAccessibleName("同期済み");
  await page.getByText("別の方法を使用", { exact: true }).click();
  const loggedOut = page.waitForResponse(
    (response) => response.url().endsWith("/api/logout") && response.status() === 200,
  );
  await page.getByRole("button", { name: "クラウド同期を停止", exact: true }).click();
  await loggedOut;
  await expect(second.getByTestId("sync-status-button")).toHaveAccessibleName("この端末に保存");
  expect((await api(second, "/me")).status).toBe(401);
  await second.close();
});

test("keeps queued edits and reconnects both sockets while another tab rotates the cookie", async ({
  page,
  context,
  request,
}) => {
  const sockets = new Map<string, WebSocketRoute>();
  await page.routeWebSocket(/\/api\/(devices|sync)\/socket/, (socket) => {
    const server = socket.connectToServer();
    server.onMessage((message) => {
      sockets.set(new URL(socket.url()).pathname, socket);
      socket.send(message);
    });
  });
  const recovery = await createVault(page);
  const auth = await passkey(page);
  await verifyHumanForLocalTest(page);
  await register(page, recovery);
  const status = page.getByTestId("sync-status-button");
  await expect(status).toHaveAccessibleName("同期済み");
  await expect.poll(() => sockets.size).toBe(2);
  const before = v.parse(pullSchema, (await api(page, "/sync?cursor=0")).body).cursor;
  const peer = await context.newPage();
  await peer.goto("/");
  await expect(peer.getByRole("heading", { name: "保管庫のロックを解除" })).toBeVisible();
  await sharePasskey(auth, peer);

  // The isolated request fixture lets D1 commit without applying Set-Cookie in either tab.
  const committed = Promise.withResolvers<number>();
  const release = Promise.withResolvers<void>();
  await peer.route("**/api/auth/reauth/verify", async (route) => {
    const response = await request.fetch(route.request(), {
      headers: await route.request().allHeaders(),
    });
    committed.resolve(response.status());
    await release.promise;
    await route.fulfill({ response });
  });
  const rotation = peer.evaluate(async (path) => {
    const client: unknown = await import(path);
    function assertVault(value: unknown): asserts value is typeof VaultClient {
      if (
        typeof value !== "object" ||
        value === null ||
        !("reauthenticate" in value) ||
        !("activeStore" in value)
      ) {
        throw new Error(`Vault module ${path} is unavailable`);
      }
    }
    assertVault(client);
    await client.reauthenticate(client.activeStore());
  }, "/src/application/vault.client.ts");
  let mutationId: string;
  try {
    expect(await Promise.race([committed.promise, rotation])).toBe(200);
    expect((await api(page, "/me")).status).toBe(401);
    const old = [...sockets.values()];
    sockets.clear();
    await Promise.all(old.map((socket) => socket.close({ code: 1008, reason: "SESSION_EXPIRED" })));
    const rejected = page.waitForResponse(
      (response) => response.url().endsWith("/api/sync") && response.request().method() === "POST",
    );
    await page.getByLabel("ページタイトル").fill("Queued during rotation");
    const response = await rejected;
    expect(response.status()).toBe(401);
    mutationId = v.parse(mutationSchema, response.request().postDataJSON()).id;
    await expect(status).toHaveAccessibleName("1件の未同期");
    await expect
      .poll(() =>
        page.evaluate(
          async () =>
            (await navigator.locks.query()).pending?.filter(
              (lock) => lock.name === "veylo-session" && lock.mode === "shared",
            ).length,
        ),
      )
      .toBe(2);
  } finally {
    release.resolve();
    await rotation;
  }
  await expect.poll(() => sockets.size).toBe(2);
  await runSyncStatusAction(page);
  await expect(status).toHaveAccessibleName("同期済み");
  const after = v.parse(pullSchema, (await api(page, `/sync?cursor=${before}`)).body);
  expect(after.events.map((event) => event.mutationId)).toEqual([mutationId]);
  await expect(page.getByLabel("ページタイトル")).toHaveValue("Queued during rotation");
});

for (const width of [390, 1024]) {
  test(`returns focus to current navigation after workspace creation at ${width}px`, async ({
    page,
  }) => {
    const recovery = await createVault(page);
    await passkey(page);
    await verifyHumanForLocalTest(page);
    await register(page, recovery);
    await page.setViewportSize({ width, height: 844 });
    const menu = page.getByRole("button", { name: "メニュー", exact: true });
    if (width <= 960) await menu.click();
    await page.getByRole("button", { name: /^ワークスペースを切り替え / }).click();
    await page.getByRole("button", { name: "ワークスペースの設定", exact: true }).click();
    const settings = page.getByRole("dialog", { name: "設定とセキュリティ" });
    await expect(settings).toBeVisible();
    await settings.getByLabel("新しいワークスペース名").fill("Focus handoff");
    await settings.getByRole("button", { name: "ワークスペースを作成", exact: true }).click();
    const picker = page.locator('button[aria-label^="ワークスペースを切り替え"]');
    await expect(picker).toHaveText("Focus handoff");
    await expect(settings.getByLabel("ワークスペース名", { exact: true })).toHaveValue(
      "Focus handoff",
    );
    await expect(settings.or(settings.locator(":focus")).and(page.locator(":focus"))).toHaveCount(
      1,
    );
    await settings.getByRole("button", { name: "閉じる", exact: true }).click();
    await expect(settings).toBeHidden();
    if (width <= 960) {
      await expect(menu).toBeFocused();
      await expect(menu).toHaveAttribute("aria-expanded", "false");
      await menu.press("Enter");
      await expect(page.getByRole("dialog", { name: "サイドバー" })).toBeVisible();
    } else {
      await expect(
        page.getByRole("button", { name: "設定とセキュリティ", exact: true }),
      ).toBeFocused();
    }
    await expect(picker).toBeVisible();
  });
}

test("requires a valid authenticator assertion and can log in with a spare passkey", async ({
  page,
}) => {
  const recovery = await createVault(page);
  await verifyHumanForLocalTest(page);
  const original = await passkey(page);
  await register(page, recovery);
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
  await page.getByRole("button", { name: "クラウド同期を停止", exact: true }).click();
  await verifyHumanForLocalTest(page);
  await openDeviceSettings(page);
  const login = page.getByRole("button", { name: "クラウド同期に再接続", exact: true });
  await page.route(
    "**/api/auth/login/verify",
    async (route) => {
      const payload = v.parse(recordSchema, route.request().postDataJSON());
      const outer = v.parse(recordSchema, payload.response);
      const inner = { ...v.parse(recordSchema, outer.response), signature: "AAAA" };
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

test("enforces multi-tab editor lock handoff and preserves sync continuity across Account A -> B -> A", async ({
  page,
  context,
  browser,
}) => {
  const recovery = await createVault(page);
  const authA = await passkey(page);
  await verifyHumanForLocalTest(page);
  await register(page, recovery);
  await page.getByLabel("ページタイトル").fill("Tab1 synced note");
  await expect(page.locator('[data-testid="sync-status-button"]')).toHaveAccessibleName("同期済み");

  await verifyMultiTabLockHandoff(page, context, authA);

  const { ctxB, pageB, credB } = await createAccountB(browser);
  await rejectAccountBCredentialOnAccountA(page, authA, credB);
  await page.getByLabel("ページタイトル").fill("Account A after B");
  await expect(page.locator('[data-testid="sync-status-button"]')).toHaveAccessibleName("同期済み");

  await runSyncStatusAction(pageB);
  await expect(pageB.getByLabel("ページタイトル")).toHaveValue("Account B private");
  await ctxB.close();
});

async function verifyMultiTabLockHandoff(
  page: Page,
  context: BrowserContext,
  authA: Awaited<ReturnType<typeof passkey>>,
) {
  const tab2 = await context.newPage();
  const tab2Auth = await sharePasskey(authA, tab2);
  await tab2.goto("/");
  await tab2.getByRole("button", { name: "パスキーで開く", exact: true }).click();
  await expect(tab2.getByRole("alert")).toContainText("別のタブ");

  await page.getByRole("button", { name: "ロック", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "保管庫のロックを解除", exact: true }),
  ).toBeVisible();
  await tab2.getByRole("button", { name: "パスキーで開く", exact: true }).click();
  await expect(tab2.getByLabel("ページタイトル")).toHaveValue("Tab1 synced note");
  await tab2.getByLabel("ページタイトル").fill("Tab2 continuation");
  await expect(tab2.locator('[data-testid="sync-status-button"]')).toHaveAccessibleName("同期済み");
  await copyPasskey(tab2Auth, authA);
  await tab2.close();

  await page.getByRole("button", { name: "パスキーで開く", exact: true }).click();
  await expect(page.getByLabel("ページタイトル")).toHaveValue("Tab2 continuation");
}

async function createAccountB(browser: Browser) {
  const ctxB = await newClientContext(browser, undefined, `acct-b-${crypto.randomUUID()}`);
  const pageB = await ctxB.newPage();
  const recoveryB = await createVault(pageB);
  await pageB.getByLabel("ページタイトル").fill("Account B private");
  const authB = await passkey(pageB);
  await verifyHumanForLocalTest(pageB);
  await register(pageB, recoveryB);
  await expect(pageB.locator('[data-testid="sync-status-button"]')).toHaveAccessibleName(
    "同期済み",
  );
  const {
    credentials: [credB],
  } = await authB.cdp.send("WebAuthn.getCredentials", { authenticatorId: authB.authenticatorId });
  return { ctxB, pageB, credB };
}

async function rejectAccountBCredentialOnAccountA(
  page: Page,
  authA: Awaited<ReturnType<typeof passkey>>,
  credB: Awaited<ReturnType<typeof createAccountB>>["credB"],
) {
  await openDeviceSettings(page);
  await page.getByRole("button", { name: "クラウド同期を停止", exact: true }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await verifyHumanForLocalTest(page);
  await authA.cdp.send("WebAuthn.addCredential", {
    authenticatorId: authA.authenticatorId,
    credential: credB,
  });
  await page.evaluate((id) => {
    const orig = navigator.credentials.get.bind(navigator.credentials);
    navigator.credentials.get = (options) =>
      orig({
        ...options,
        publicKey: options?.publicKey && {
          ...options.publicKey,
          allowCredentials: [{ type: "public-key", id: Uint8Array.fromBase64(id) }],
        },
      });
  }, credB.credentialId);
  await openDeviceSettings(page);
  await page.getByRole("button", { name: "クラウド同期に再接続", exact: true }).click();
  await expect(page.getByRole("alert")).toContainText("別のアカウント");
  expect((await api(page, "/me")).status).toBe(401);

  await authA.cdp.send("WebAuthn.removeCredential", {
    authenticatorId: authA.authenticatorId,
    credentialId: credB.credentialId,
  });
  await page.evaluate(() => {
    Reflect.deleteProperty(navigator.credentials, "get");
  });
  await page.getByRole("button", { name: "クラウド同期に再接続", exact: true }).click();
  await expect(page.getByRole("button", { name: "今すぐ同期", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "閉じる", exact: true }).click();
}

async function openDeviceSettings(page: Page) {
  await page.getByRole("button", { name: "設定とセキュリティ", exact: true }).click();
  await page.getByRole("tab", { name: "アカウントと端末", exact: true }).click();
}

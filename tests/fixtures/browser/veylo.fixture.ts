import {
  type Browser,
  type BrowserContext,
  type BrowserContextOptions,
  type CDPSession,
  type TestInfo,
  type Page,
  test,
  expect,
} from "@playwright/test";
import { PQ_SUITE } from "../../../packages/shared/src/device-auth";
import { humanCookie } from "../human";

const authenticators = new WeakMap<Page, { cdp: CDPSession; authenticatorId: string }>();

function clientIpForTest(suffix?: string) {
  const base = `test-${test.info().testId}`;
  return suffix ? `${base}-${suffix}` : base;
}

const suiteHeaders: Record<string, string> =
  process.env.MODE === "pq-review" && process.env.DEV === "true"
    ? { "X-Veylo-Suite": PQ_SUITE }
    : {};

export function apiHeaders(headers: Record<string, string> = {}, clientIp = clientIpForTest()) {
  return { ...suiteHeaders, ...headers, "CF-Connecting-IP": clientIp };
}

export async function newClientContext(
  browser: Browser,
  options?: BrowserContextOptions,
  clientIp = clientIpForTest(crypto.randomUUID()),
) {
  const info = test.info();
  const context = await browser.newContext({
    baseURL: info.project.use.baseURL,
    ...options,
  });
  await context.route("**/api/**", (route) =>
    route.continue({
      headers: { ...route.request().headers(), "CF-Connecting-IP": clientIp },
    }),
  );
  return context;
}

const beforeEachFixture1 = async ({ context }: { context: BrowserContext }, info: TestInfo) => {
  // Each scenario represents a different client, so its auth attempts have an independent limit.
  await context.route(`${info.project.use.baseURL}/api/**`, (route) =>
    route.continue({
      headers: { ...route.request().headers(), "CF-Connecting-IP": clientIpForTest() },
    }),
  );
};
export async function chooseLocalVault(page: Page) {
  await page.getByRole("button", { name: "新しく始める", exact: true }).click();
  await page.getByRole("button", { name: "この端末だけで使う", exact: true }).click();
}
export async function waitForEditor(page: Page) {
  const editor = page.getByRole("textbox", { name: "ページ本文", exact: true });
  await expect(editor).toBeVisible();
  return editor;
}

export async function createVault(page: Page) {
  await page.goto("/");
  return createVaultOnPage(page);
}

export async function createVaultOnPage(page: Page) {
  await passkey(page, true);
  await chooseLocalVault(page);
  const recoveryKey = await page.getByTestId("recovery-key").innerText();
  await page.getByRole("button", { name: "保管したのでパスキーを設定", exact: true }).click();
  await expect(page.getByLabel("ページタイトル")).toHaveValue("使い方");
  await waitForEditor(page);
  return recoveryKey;
}
export async function runSyncStatusAction(page: Page) {
  await page.getByTestId("sync-status-button").click();
  await page
    .getByRole("dialog", { name: "同期ステータス" })
    .getByRole("button", { name: /^(今すぐ同期|保存を再試行)$/ })
    .click();
}

export async function unlockPasskey(page: Page) {
  await page.getByRole("button", { name: "パスキーで開く", exact: true }).click();
}
export async function unlockWithRecovery(page: Page, recoveryKey: string) {
  await page.getByText("別の方法を使用", { exact: true }).click();
  await page.getByRole("button", { name: "アクセスを回復する", exact: true }).click();
  await page.getByLabel("復旧キー", { exact: true }).fill(recoveryKey);
  await page.getByRole("button", { name: "保管庫を解除", exact: true }).click();
}

export async function human(page: Page) {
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

export async function api(
  page: Page,
  path: string,
  body?: unknown,
  method = body === undefined ? "GET" : "POST",
) {
  return page.evaluate(
    async ({
      path: candidatePath,
      body: candidateBody,
      method: candidateMethod,
      suiteHeaders: suite,
    }) => {
      const r = await fetch(`/api${candidatePath}`, {
        method: candidateMethod,
        credentials: "same-origin",
        headers:
          candidateBody === undefined
            ? {}
            : { ...suite, "Content-Type": "application/json", "X-Veylo-Request": "1" },
        body: candidateBody === undefined ? undefined : JSON.stringify(candidateBody),
      });
      const data: unknown = await r.json();
      return { status: r.status, body: data };
    },
    { path, body, method, suiteHeaders },
  );
}
export async function passkey(page: Page, hasPrf = false) {
  const existing = authenticators.get(page);
  const cdp = existing ? existing.cdp : await page.context().newCDPSession(page);
  if (existing) {
    try {
      await cdp.send("WebAuthn.removeVirtualAuthenticator", {
        authenticatorId: existing.authenticatorId,
      });
    } catch {
      // Ignore if test removed the authenticator directly.
    }
  } else {
    await cdp.send("WebAuthn.enable");
  }
  const { authenticatorId } = await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: {
      protocol: "ctap2",
      hasPrf,
      transport: "internal",
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  });
  authenticators.set(page, { cdp, authenticatorId });
  return { cdp, authenticatorId };
}

export async function openManualApproval(page: Page) {
  const disclosure = page.getByText("手動で承認する", { exact: true });
  const expanded = await disclosure.evaluate((summary) => summary.closest("details")?.open);
  if (!expanded) await disclosure.click();
  const switchMethod = page.getByRole("button", {
    name: "手動の承認情報に切り替える",
    exact: true,
  });
  const manual = page.getByRole("textbox", { name: "承認確認情報", exact: true });
  await expect(switchMethod.or(manual)).toBeVisible();
  if (await switchMethod.isVisible()) await switchMethod.click();
  await expect(manual).toBeVisible();
}

export async function copyDeviceApprovalLink(page: Page) {
  await openManualApproval(page);
  return copyApprovalLink(page);
}

export async function copyOobApprovalLink(page: Page) {
  await page.getByText("QRコードを読み取れない場合", { exact: true }).click();
  return copyApprovalLink(page);
}

async function copyApprovalLink(page: Page) {
  const origin = new URL(page.url()).origin;
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"], { origin });
  await page.getByRole("button", { name: "承認リンクをコピー", exact: true }).click();
  await expect(page.getByText("承認リンクをコピーしました", { exact: true })).toBeVisible();
  return page.evaluate(() => navigator.clipboard.readText());
}

export async function openDeviceApprovalLink(page: Page, link: string, unlock = true) {
  await page.goto(link);
  const dialog = page.getByRole("dialog", { name: "新しい端末の承認" });
  if (unlock) {
    const unlockButton = page.getByRole("button", { name: "パスキーで開く", exact: true });
    await expect(dialog.or(unlockButton)).toBeVisible();
    if (await unlockButton.isVisible()) await unlockButton.click();
  }
  return dialog;
}

export async function approveDeviceFromLink(page: Page, link: string) {
  const dialog = await openDeviceApprovalLink(page, link);
  await dialog.getByRole("button", { name: "この端末を承認", exact: true }).click();
  const confirmation = await dialog
    .getByRole("textbox", { name: "承認確認情報", exact: true })
    .inputValue();
  expect(confirmation).toBeTruthy();
  await dialog.getByRole("button", { name: "閉じる", exact: true }).click();
  return confirmation;
}

export async function confirmDeviceApproval(page: Page, confirmation: string) {
  await openManualApproval(page);
  await page.getByRole("textbox", { name: "承認確認情報", exact: true }).fill(confirmation);
  await page.getByRole("button", { name: "確認して解除", exact: true }).click();
}

export async function register(page: Page, recoveryKey: string) {
  await page.getByRole("button", { name: "設定とセキュリティ", exact: true }).click();
  await page.getByRole("tab", { name: "アカウントと端末", exact: true }).click();
  const verified = page.waitForResponse((r) => r.url().endsWith("/api/auth/register/verify"));
  await page.getByLabel("復旧キー", { exact: true }).fill(recoveryKey);
  await page.getByRole("button", { name: "パスキーを設定して同期", exact: true }).click();
  await expect(
    page.getByRole("status").filter({ hasText: "パスキーを登録しました" }),
  ).toBeVisible();
  await page.getByRole("button", { name: "閉じる", exact: true }).click();
  return verified;
}
export function registerFixtureHooks() {
  test.beforeEach(beforeEachFixture1);
}

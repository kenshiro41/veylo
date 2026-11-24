import { type BrowserContext, type TestInfo, type Page, test, expect } from "@playwright/test";
export const master = "my very private master password";
const beforeEachFixture1 = async ({ context }: { context: BrowserContext }, info: TestInfo) => {
  // Each scenario represents a different client, so its auth attempts have an independent limit.
  await context.route(`${info.project.use.baseURL}/api/**`, (route) =>
    route.continue({
      headers: { ...route.request().headers(), "CF-Connecting-IP": `test-${info.testId}` },
    }),
  );
};
export async function chooseLocalVault(page: Page) {
  await page.getByRole("button", { name: "新しく始める", exact: true }).click();
  await page.getByRole("button", { name: "この端末だけで使う", exact: true }).click();
}
export async function createVault(page: Page) {
  await page.goto("/");
  await chooseLocalVault(page);
  await page.getByLabel("マスターパスワード", { exact: true }).fill(master);
  await page.getByLabel("マスターパスワード（確認）").fill(master);
  await page.getByRole("button", { name: "保管庫をつくる", exact: true }).click();
  const recoveryKey = await page.locator(".recovery-key").innerText();
  await page.getByRole("button", { name: "安全な場所に保管しました" }).click();
  await expect(page.getByLabel("ページタイトル")).toHaveValue("使い方");
  return recoveryKey;
}
export async function api(
  page: Page,
  path: string,
  body?: unknown,
  method = body === undefined ? "GET" : "POST",
) {
  return page.evaluate(
    async ({ path: candidatePath, body: candidateBody, method: candidateMethod }) => {
      const r = await fetch(`/api${candidatePath}`, {
        method: candidateMethod,
        credentials: "same-origin",
        headers:
          candidateBody === undefined
            ? {}
            : { "Content-Type": "application/json", "X-Veylo-Request": "1" },
        body: candidateBody === undefined ? undefined : JSON.stringify(candidateBody),
      });
      const data: unknown = await r.json();
      return { status: r.status, body: data };
    },
    { path, body, method },
  );
}
export async function passkey(page: Page, hasPrf = false) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("WebAuthn.enable");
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
  return { cdp, authenticatorId };
}
export async function register(page: Page, recoveryKey: string) {
  await page.getByRole("button", { name: "設定とセキュリティ", exact: true }).click();
  await page.getByRole("button", { name: "アカウントと端末", exact: true }).click();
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

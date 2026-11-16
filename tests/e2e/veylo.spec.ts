import { Buffer } from "node:buffer";
import { test, expect, type Page } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import legacyBackup from "../fixtures/legacy-backup.json";
import { notionZip } from "../fixtures/notion-export";
import {
  pullSchema,
  deviceSchema,
  keyBundleSchema,
  attachmentSchema,
  workspaceSchema,
} from "../../packages/shared/src/index";
import {
  unlock,
  encryptAttachment,
  decryptAttachment,
  changePassword,
  rotateVault,
  verifyBackup,
} from "../../packages/crypto/src/index";

const master = "my very private master password";
test.beforeEach(async ({ context }, info) => {
  // Each scenario represents a different client, so its auth attempts have an independent limit.
  await context.route("http://localhost:4317/api/**", (route) =>
    route.continue({
      headers: {
        ...route.request().headers(),
        "CF-Connecting-IP": `192.0.2.${(info.line % 254) + 1}`,
      },
    }),
  );
});
async function createVault(page: Page) {
  await page.goto("/");
  await page.getByLabel("マスターパスワード", { exact: true }).fill(master);
  await page.getByLabel("マスターパスワード（確認）").fill(master);
  await page.getByRole("button", { name: "保管庫をつくる", exact: true }).click();
  const recoveryKey = await page.locator(".recovery-key").innerText();
  await page.getByRole("button", { name: "安全な場所に保管しました" }).click();
  await expect(page.getByLabel("ページタイトル")).toHaveValue("使い方");
  return recoveryKey;
}
async function api(
  page: Page,
  path: string,
  body?: unknown,
  method = body === undefined ? "GET" : "POST",
) {
  return page.evaluate(
    async ({ path, body, method }) => {
      const r = await fetch(`/api${path}`, {
        method,
        credentials: "same-origin",
        headers:
          body === undefined ? {} : { "Content-Type": "application/json", "X-Veylo-Request": "1" },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const data: unknown = await r.json();
      return { status: r.status, body: data };
    },
    { path, body, method },
  );
}
async function passkey(page: Page) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  const { authenticatorId } = await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: {
      protocol: "ctap2",
      transport: "internal",
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  });
  return { cdp, authenticatorId };
}
async function register(page: Page) {
  await page.getByRole("button", { name: "設定とセキュリティ", exact: true }).click();
  await page.getByRole("button", { name: "端末管理", exact: true }).click();
  const verified = page.waitForResponse((r) => r.url().endsWith("/api/auth/register/verify"));
  await page.getByRole("button", { name: "パスキーを登録して同期", exact: true }).click();
  await expect(page.locator('p[role="status"]')).toContainText("パスキーを登録しました");
  await page.getByRole("button", { name: "閉じる", exact: true }).click();
  return verified;
}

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
  await expect(page.getByRole("heading", { name: "保管庫を解除", exact: true })).toBeVisible();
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

test("Turnstileの安全確認なしでは認証・同期APIを実行できない", async ({ page, context }) => {
  for (const path of ["/auth/login/options", "/auth/register/verify", "/sync"]) {
    const response = await page.request.post(`/api${path}`, {
      data: {},
      headers: { Origin: "http://localhost:4317", "X-Veylo-Request": "1" },
    });
    expect(response.status()).toBe(403);
    expect(await response.json()).toMatchObject({ error: "TURNSTILE_REQUIRED" });
  }
  await createVault(page);
  await passkey(page);
  expect((await register(page)).status()).toBe(200);
  const human = (await context.cookies()).find((cookie) => cookie.name === "veylo_human");
  expect(human).toMatchObject({ httpOnly: true, sameSite: "Strict", path: "/" });
  await context.clearCookies({ name: "veylo_human" });
  const blocked = await page.request.get("/api/keys");
  expect(blocked.status()).toBe(403);
  expect(await blocked.json()).toMatchObject({ error: "TURNSTILE_REQUIRED" });
});

test("ワークスペースを作成・切り替え・招待し、別アカウントで共有編集できる", async ({
  page,
  browser,
}) => {
  test.setTimeout(120000);
  page.setDefaultTimeout(15000);
  const memberContext = await browser.newContext({ baseURL: test.info().project.use.baseURL });
  const member = await memberContext.newPage();
  try {
    await createVault(page);
    await passkey(page);
    await register(page);
    const personalId = workspaceSchema
      .array()
      .parse((await api(page, "/workspaces")).body)
      .find((workspace) => !workspace.access)!.id;
    await page.getByLabel("ページタイトル").fill("所有者の個人メモ");
    await page.getByRole("button", { name: "ワークスペースの設定", exact: true }).click();
    await page.getByLabel("ワークスペース名", { exact: true }).fill("個人ノート");
    await page.getByRole("button", { name: "名前を保存", exact: true }).click();
    await expect(page.locator(".workspace-select button")).toHaveText("個人ノート");
    await page.getByLabel("新しいワークスペース名").fill("チームA");
    await page.getByRole("button", { name: "ワークスペースを作成", exact: true }).click();
    await expect(page.locator(".workspace-select button")).toHaveText("チームA");
    const sharedId = workspaceSchema
      .array()
      .parse((await api(page, "/workspaces")).body)
      .find((workspace) => workspace.id !== personalId)!.id;
    await page.getByRole("button", { name: "閉じる", exact: true }).click();
    await page.getByRole("button", { name: "ページを追加", exact: true }).click();
    await page.getByLabel("ページタイトル").fill("共同メモ");
    const sharedURL = page.url();
    expect(new URL(sharedURL).pathname).toMatch(new RegExp(`^/${sharedId}/pages/[0-9a-f-]{36}$`));
    await page.locator(".bn-editor").click();
    await page.keyboard.type("Shared text");
    await page.getByRole("button", { name: "ワークスペースの設定", exact: true }).click();
    await page.getByLabel("新しいワークスペース名").fill("チームB");
    await page.getByRole("button", { name: "ワークスペースを作成", exact: true }).click();
    await expect(page.locator(".workspace-select button")).toHaveText("チームB");
    await page.getByRole("button", { name: "閉じる", exact: true }).click();
    await expect(page.getByRole("navigation", { name: "ページ一覧" })).not.toContainText(
      "共同メモ",
    );
    await page.getByRole("button", { name: /^ワークスペースを切り替え / }).click();
    await page.getByPlaceholder("ワークスペースを検索", { exact: true }).fill("ームA");
    await expect(page.getByRole("option", { name: "チームB", exact: true })).toHaveCount(0);
    await page.getByRole("option", { name: "チームA", exact: true }).click();
    await expect(page.getByLabel("ページタイトル")).toHaveValue("共同メモ");
    await page.getByRole("button", { name: "ワークスペースの設定", exact: true }).click();
    await page.getByRole("button", { name: "招待コードを発行", exact: true }).click();
    const code = await page.getByRole("textbox", { name: "招待コード", exact: true }).inputValue();
    await page.getByRole("button", { name: "閉じる", exact: true }).click();

    await createVault(member);
    await passkey(member);
    await register(member);
    expect((await api(member, `/sync?workspace=${sharedId}`)).status).toBe(404);
    await member.getByRole("button", { name: "ワークスペースの設定", exact: true }).click();
    await member.getByLabel("受け取った招待コード").fill(code);
    await member.getByRole("button", { name: "ワークスペースに参加", exact: true }).click();
    await expect(member.locator(".workspace-select button")).toHaveText("チームA");
    await expect(member.getByLabel("ワークスペース名", { exact: true })).toBeDisabled();
    await member.getByRole("button", { name: "閉じる", exact: true }).click();
    await expect(member.getByLabel("ページタイトル")).toHaveValue("共同メモ");
    await expect(member.locator(".bn-editor")).toContainText("Shared text");
    await expect(member.getByRole("navigation", { name: "ページ一覧" })).not.toContainText(
      "所有者の個人メモ",
    );
    await member.getByLabel("ページタイトル").fill("メンバーによる編集");
    await expect(page.getByLabel("ページタイトル")).toHaveValue("メンバーによる編集");
    const rows = workspaceSchema.array().parse((await api(member, "/workspaces")).body);
    const joined = rows.find((w) => w.id === sharedId)!;
    expect(
      (await api(member, `/workspaces/${sharedId}`, { metadata: joined.metadata }, "PUT")).status,
    ).toBe(403);
    const [id, token] = code.split(".");
    expect(
      (await api(member, "/workspaces/join", { id, token, access: joined.access })).status,
    ).toBe(409);
    const personalEvents = pullSchema.parse((await api(member, "/sync?cursor=0")).body).events;
    expect(
      personalEvents.every(
        (e: { item: { vaultId: string } }) =>
          e.item.vaultId !== personalId && e.item.vaultId !== sharedId,
      ),
    ).toBe(true);

    await page.getByRole("button", { name: /^ワークスペースを切り替え / }).click();
    await page.getByPlaceholder("ワークスペースを検索", { exact: true }).fill("個人");
    await page.getByRole("option", { name: "個人ノート", exact: true }).click();
    await expect(page.getByLabel("ページタイトル")).toHaveValue("所有者の個人メモ");
    await page.getByRole("button", { name: "ロック", exact: true }).click();
    await page.goto(sharedURL);
    await page.getByLabel("マスターパスワード", { exact: true }).fill(master);
    await page.getByRole("button", { name: "保管庫を解除", exact: true }).click();
    await expect(page.locator(".workspace-select button")).toHaveText("チームA");
    await expect(page.getByLabel("ページタイトル")).toHaveValue("メンバーによる編集");
    await memberContext.setOffline(true);
    await member.getByRole("button", { name: "ロック", exact: true }).click();
    await member.getByLabel("マスターパスワード", { exact: true }).fill(master);
    await member.getByRole("button", { name: "保管庫を解除", exact: true }).click();
    await expect(member.getByLabel("ページタイトル")).toHaveValue("メンバーによる編集");

    await page.getByRole("button", { name: "ワークスペースの設定", exact: true }).click();
    await page.getByRole("button", { name: "全員への共有を停止して鍵を更新", exact: true }).click();
    await expect(page.locator('p[role="status"]')).toContainText("共有を停止して鍵を更新しました");
    await page.getByRole("button", { name: "閉じる", exact: true }).click();
    await page.getByLabel("ページタイトル").fill("共有停止後のメモ");
    await expect
      .poll(async () =>
        pullSchema
          .parse((await api(page, `/sync?workspace=${sharedId}`)).body)
          .events.some((event) => event.item.keyVersion === 2),
      )
      .toBe(true);
    await expect(member.getByLabel("ページタイトル")).toHaveValue("メンバーによる編集");
    await memberContext.setOffline(false);
    await expect(member.locator(".workspace-select button")).not.toHaveText("チームA");
    expect((await api(member, `/sync?workspace=${sharedId}`)).status).toBe(404);

    await page.getByRole("button", { name: "ワークスペースの設定", exact: true }).click();
    await page.getByRole("button", { name: "招待コードを発行", exact: true }).click();
    const renewed = await page
      .getByRole("textbox", { name: "招待コード", exact: true })
      .inputValue();
    await page.getByRole("button", { name: "閉じる", exact: true }).click();
    await member.getByRole("button", { name: "ワークスペースの設定", exact: true }).click();
    await member.getByLabel("受け取った招待コード").fill(renewed);
    await member.getByRole("button", { name: "ワークスペースに参加", exact: true }).click();
    await expect(member.locator(".workspace-select button")).toHaveText("チームA");
    await member.getByRole("button", { name: "閉じる", exact: true }).click();
    await expect(member.getByLabel("ページタイトル")).toHaveValue("共有停止後のメモ");
  } finally {
    await memberContext.close();
  }
});
for (const touch of [false, true]) {
  test.describe(touch ? "セキュリティアイコン（タッチ）" : "セキュリティアイコン（マウス）", () => {
    test.use({ hasTouch: touch, viewport: touch ? { width: 390, height: 844 } : undefined });

    test("説明を表示し、操作を終えたら閉じる", async ({ page }) => {
      await page.goto("/");
      if (!touch) {
        const icon = page.getByRole("button", { name: "エンドツーエンド暗号化", exact: true });
        await icon.hover();
        await expect(page.getByRole("tooltip")).toHaveText("エンドツーエンド暗号化");
      }
      await createVault(page);

      for (const [region, label] of [
        [".breadcrumbs", "プライベート"],
        [".document-meta", "プライベート"],
        [".document-meta", "エンドツーエンド暗号化"],
        ...(!touch ? ([[".sidebar-section-title", "プライベート"]] as const) : []),
      ] as const) {
        const icon = page.locator(region).getByRole("button", { name: label, exact: true });
        const tooltip = page.getByRole("tooltip", { name: label, exact: true });
        await expect(icon).toBeVisible();
        await expect(icon).toHaveText("");
        await expect(tooltip).toBeHidden();
        if (touch) await icon.tap();
        else await icon.hover();
        await expect(tooltip).toHaveText(label);
        await expect(tooltip).toBeVisible();
        if (touch) await page.locator(".document-rule").tap();
        else await page.mouse.move(0, 0);
        await expect(tooltip).toBeHidden();

        if (!touch) {
          await icon.focus();
          await page.keyboard.press("Shift+Tab");
          await page.keyboard.press("Tab");
          await expect(tooltip).toHaveText(label);
          await page.keyboard.press("Escape");
          await expect(tooltip).toBeHidden();
          await icon.blur();
        }
      }
    });
  });
}
for (const blockColor of [true, false]) {
  test(`${blockColor ? "ブロック" : "文字選択"}の文字色・背景色を反映し、改行後と再読込後も保持する`, async ({
    page,
  }) => {
    await createVault(page);
    await page.getByRole("button", { name: "ページを追加", exact: true }).click();
    await page.getByLabel("ページタイトル").fill("色の保持");
    const editor = page.locator(".bn-editor");
    const paragraphs = editor.locator(".bn-inline-content");
    await paragraphs.first().click();
    await page.keyboard.type("first line");
    if (!blockColor) await page.keyboard.press("ControlOrMeta+a");

    for (const [attribute, color] of [
      ["data-text-color", "red"],
      ["data-background-color", "yellow"],
    ]) {
      if (blockColor) {
        await paragraphs.first().hover();
        await page.getByRole("button", { name: "ブロックメニュー", exact: true }).click();
        await page.getByRole("menuitem", { name: "色を変更", exact: true }).hover();
      } else {
        await page.getByRole("button", { name: "色", exact: true }).click();
      }
      await page
        .getByRole("menuitem")
        .filter({ has: page.locator(`[${attribute}="${color}"]`) })
        .click();
    }

    const text = (index: number) =>
      blockColor
        ? paragraphs.nth(index)
        : paragraphs.nth(index).locator('[data-style-type="textColor"]').first();
    const background = (index: number) =>
      blockColor
        ? paragraphs.nth(index).locator("..")
        : paragraphs.nth(index).locator('[data-style-type="backgroundColor"]').first();
    await expect(text(0)).toHaveCSS("color", "rgb(224, 62, 62)");
    await expect(background(0)).toHaveCSS("background-color", "rgb(251, 243, 219)");

    await paragraphs.first().click();
    await page.keyboard.press("End");
    await expect
      .poll(() => page.evaluate(() => getSelection()?.anchorOffset))
      .toBe("first line".length);
    // Let the editor observe the browser's native caret movement before Enter.
    await page.evaluate(() => document.dispatchEvent(new Event("selectionchange")));
    await page.keyboard.press("Enter");
    await page.keyboard.type("second line");
    await expect(paragraphs.first()).toHaveText("first line");
    await expect(paragraphs.nth(1)).toHaveText("second line");
    await page.keyboard.press("Enter");
    await page.keyboard.press("Enter");
    await page.keyboard.type("after blank line");
    await expect(paragraphs.nth(3)).toHaveText("after blank line");
    await page.keyboard.press("Shift+Enter");
    await page.keyboard.type("soft break");
    await expect(paragraphs).toHaveCount(4);
    for (const index of [0, 1, 3]) {
      await expect(text(index)).toHaveCSS("color", "rgb(224, 62, 62)");
      await expect(background(index)).toHaveCSS("background-color", "rgb(251, 243, 219)");
    }

    await page.getByRole("button", { name: "ロック", exact: true }).click();
    await page.reload();
    await page.getByLabel("マスターパスワード", { exact: true }).fill(master);
    await page.getByRole("button", { name: "保管庫を解除", exact: true }).click();
    await page
      .getByRole("navigation", { name: "ページ一覧" })
      .getByRole("button", { name: /色の保持/ })
      .click();
    await expect(paragraphs.nth(3)).toContainText("soft break");
    for (const index of [0, 1, 3]) {
      await expect(text(index)).toHaveCSS("color", "rgb(224, 62, 62)");
      await expect(background(index)).toHaveCSS("background-color", "rgb(251, 243, 219)");
    }
    await page.getByRole("button", { name: "テーマ切り替え", exact: true }).click();
    for (const index of [0, 1, 3]) {
      await expect(text(index)).toHaveCSS("color", "rgb(236, 64, 64)");
      await expect(background(index)).toHaveCSS("background-color", "rgb(181, 139, 0)");
    }
  });
}

test("メモ編集・階層・検索・暗号化保存・オフライン解除・履歴", async ({ page, context }) => {
  await createVault(page);
  await expect(page.locator(".bn-editor")).toBeVisible();
  await page.getByLabel("ページタイトル").fill("秘密のプロジェクト");
  await page.getByRole("button", { name: "タグ", exact: true }).click();
  await page.getByRole("combobox", { name: "タグを検索", exact: true }).fill("仕事, 個人");
  await page.getByRole("option", { name: "「仕事, 個人」を追加", exact: true }).click();
  await page.getByLabel("ページタイトル").click();
  await page.locator(".bn-editor").press("ControlOrMeta+End");
  await page.locator(".bn-editor").press("Enter");
  await page.keyboard.type("offline private memo");
  await page.getByRole("button", { name: "ロック", exact: true }).click();
  await expect(page.getByRole("heading", { name: "保管庫を解除", exact: true })).toBeVisible();
  await expect(page.getByText("offline private memo", { exact: true })).toHaveCount(0);
  await context.setOffline(true);
  await page.getByLabel("マスターパスワード", { exact: true }).fill(master);
  await page.getByRole("button", { name: "保管庫を解除", exact: true }).click();
  await expect(page.getByLabel("ページタイトル")).toHaveValue("秘密のプロジェクト");
  await expect(page.locator(".bn-editor")).toContainText("offline private memo");
  await page.getByRole("button", { name: "ページを追加", exact: true }).click();
  await page.getByLabel("ページタイトル").fill("子ページ");
  await page.getByRole("button", { name: /^親ページ / }).click();
  await page.getByPlaceholder("親ページを検索", { exact: true }).fill("プロジェクト");
  await page.getByRole("option", { name: "秘密のプロジェクト", exact: true }).click();
  await page.getByLabel("ページを検索").fill("子ページ");
  await expect(page.getByRole("navigation", { name: "ページ一覧" })).toContainText("子ページ");
  await expect(page.getByRole("navigation", { name: "ページ一覧" })).not.toContainText(
    "秘密のプロジェクト",
  );
  await page.getByLabel("ページを検索").fill("");
  await page.getByRole("button", { name: "変更履歴", exact: true }).click();
  await expect(page.locator(".history-list")).toContainText("子ページ");
  const persisted = await page.evaluate(
    async () =>
      new Promise<string>((resolve, reject) => {
        const open = indexedDB.open("veylo-v1");
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          const tx = open.result.transaction(["items", "queue", "meta"]);
          const result: unknown[] = [];
          for (const name of ["items", "queue", "meta"]) {
            const r = tx.objectStore(name).getAll();
            r.onsuccess = () => result.push(r.result);
          }
          tx.oncomplete = () => {
            open.result.close();
            resolve(JSON.stringify(result));
          };
        };
      }),
  );
  expect(persisted).not.toContain("秘密のプロジェクト");
  expect(persisted).not.toContain("offline private memo");
  expect(persisted).not.toContain(master);
  await context.setOffline(false);
});
test("メモ専用保管庫の暗号化バックアップと復元", async ({ page, browser }) => {
  await createVault(page);
  await expect(page.getByRole("navigation", { name: "保管庫" })).not.toContainText("パスワード");
  await page.getByLabel("ページタイトル").fill("Private note");
  await page.getByRole("button", { name: "設定とセキュリティ", exact: true }).click();
  await page.getByLabel("マスターパスワードで確認").fill(master);
  const downloading = page.waitForEvent("download");
  await page.getByRole("button", { name: "バックアップを書き出す", exact: true }).click();
  const download = await downloading;
  const path = await download.path();
  expect(path).toBeTruthy();
  const clean = await browser.newContext();
  const restored = await clean.newPage();
  await restored.goto("/");
  await restored.getByRole("button", { name: "暗号化バックアップから復元", exact: true }).click();
  await restored.getByLabel("バックアップファイル").setInputFiles(path!);
  await restored.getByRole("dialog").getByLabel("マスターパスワード", { exact: true }).fill(master);
  await restored.getByRole("button", { name: "検証して復元", exact: true }).click();
  await expect(restored.getByLabel("ページタイトル")).toHaveValue("Private note");
  await expect(restored.getByRole("dialog")).not.toBeVisible();
  await expect(restored.getByRole("navigation", { name: "保管庫" })).not.toContainText(
    "パスワード",
  );
  await clean.close();
});
test("セッション失効・ログアウト後も同じパスキーで再ログインし、最後の承認済み端末を保護する", async ({
  page,
}) => {
  await createVault(page);
  await passkey(page);
  await register(page);
  await page.getByLabel("ページタイトル").fill("再ログイン後も残るメモ");
  await page.locator(".sync-button").click();
  await expect(page.locator(".sync-button")).toHaveText("同期済み");
  const devices = deviceSchema.array().parse((await api(page, "/devices")).body);
  expect(await api(page, `/devices/${devices[0].id}/revoke`, {})).toEqual({
    status: 409,
    body: { error: "LAST_APPROVED_DEVICE" },
  });
  const settings = async () => {
    await page.getByRole("button", { name: "設定とセキュリティ", exact: true }).click();
    await page.getByRole("button", { name: "端末管理", exact: true }).click();
  };
  // End the server session while the open app still believes it is connected.
  expect((await api(page, "/logout", {})).status).toBe(200);
  await page.locator(".sync-button").click();
  await expect(page.getByRole("alert")).toContainText("パスキーでログイン");
  await settings();
  for (let attempt = 0; attempt < 2; attempt++) {
    await page.getByRole("button", { name: "パスキーでログイン", exact: true }).click();
    await expect(page.getByText("1個の有効なセッション", { exact: true })).toBeVisible();
    expect((await api(page, "/me")).body).toMatchObject({
      approved: true,
      deviceId: devices[0].id,
    });
    await page
      .getByRole("button", {
        name: attempt === 0 ? "すべてのセッションを終了" : "セッションを終了",
        exact: true,
      })
      .click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(page.getByLabel("ページタイトル")).toHaveValue("再ログイン後も残るメモ");
    await settings();
  }
  await page.getByRole("button", { name: "閉じる", exact: true }).click();
  await page.getByRole("button", { name: "ロック", exact: true }).click();
  await page.getByRole("button", { name: "パスキーでログイン", exact: true }).click();
  await expect(page.getByRole("heading", { name: "保管庫を解除", exact: true })).toBeVisible();
  await page.getByLabel("マスターパスワード", { exact: true }).fill(master);
  await page.getByRole("button", { name: "保管庫を解除", exact: true }).click();
  await expect(page.getByLabel("ページタイトル")).toHaveValue("再ログイン後も残るメモ");
});

test("Passkey・端末承認・D1同期・冪等性・認可・失効", async ({ page, browser }) => {
  const recovery = await createVault(page);
  const auth = await passkey(page);
  const verification = await register(page);
  expect(
    (await api(page, "/auth/register/verify", verification.request().postDataJSON())).status,
  ).toBe(400);
  await page.getByLabel("ページタイトル").fill("Cross-device secret");
  await page
    .getByRole("button", { name: /未同期|同期済み|同期を再試行/ })
    .first()
    .click();
  await expect(page.locator(".sync-button")).toHaveText("同期済み");
  await expect
    .poll(
      async () => pullSchema.parse((await api(page, "/sync?cursor=0")).body).events.at(-1)?.item,
    )
    .toBeTruthy();
  const events = pullSchema.parse((await api(page, "/sync?cursor=0")).body).events;
  const event = events.at(-1)!;
  expect(JSON.stringify(events)).not.toContain("Cross-device secret");
  const mutation = { id: event.mutationId, baseVersion: event.version - 1, item: event.item };
  const keyResponse = (await api(page, "/keys")).body as { bundle: unknown; version: number };
  const bundle = keyBundleSchema.parse(keyResponse.bundle);
  const keys = await unlock(bundle, master);
  const asset = await encryptAttachment(
    keys.get(bundle.vaults[0].id)!,
    bundle.vaults[0].id,
    1,
    new TextEncoder().encode("private attachment"),
  );
  expect((await api(page, `/files/${asset.id}`, asset, "PUT")).status).toBe(200);
  const downloaded = attachmentSchema.parse((await api(page, `/files/${asset.id}`)).body);
  expect(new TextDecoder().decode(await decryptAttachment(keys, downloaded))).toBe(
    "private attachment",
  );
  expect(JSON.stringify(downloaded)).not.toContain("private attachment");
  expect(
    (
      await api(
        page,
        `/files/${asset.id}`,
        { ...asset, content: { ...asset.content, data: "AAAA" } },
        "PUT",
      )
    ).status,
  ).toBe(409);
  expect((await api(page, "/sync", mutation)).status).toBe(200);
  const afterReplay = pullSchema.parse((await api(page, "/sync?cursor=0")).body).events;
  expect(afterReplay.length).toBe(events.length);
  const collision = {
    ...mutation,
    id: crypto.randomUUID(),
    baseVersion: 0,
    item: { ...event.item, revisionId: "" },
  };
  collision.item.revisionId = collision.id;
  expect((await api(page, "/sync", collision)).status).toBe(409);
  const second = await browser.newContext();
  const newPage = await second.newPage();
  await newPage.goto("/");
  const otherAuth = await passkey(newPage);
  // The emulated security key moves between browsers; keep its signature counter in sync.
  async function copyPasskey(source: typeof auth, destination: typeof auth) {
    const { credentials } = await source.cdp.send("WebAuthn.getCredentials", {
      authenticatorId: source.authenticatorId,
    });
    await destination.cdp.send("WebAuthn.clearCredentials", {
      authenticatorId: destination.authenticatorId,
    });
    for (const credential of credentials)
      await destination.cdp.send("WebAuthn.addCredential", {
        authenticatorId: destination.authenticatorId,
        credential,
      });
  }
  await copyPasskey(auth, otherAuth);
  await newPage.getByRole("button", { name: "パスキーでログイン", exact: true }).click();
  await expect(
    newPage.getByText("既存端末の「設定 → 端末管理」で、この端末を承認してください。"),
  ).toBeVisible();
  expect((await api(newPage, "/keys")).status).toBe(403);
  expect((await api(newPage, "/sync?cursor=0")).status).toBe(403);
  const list = deviceSchema.array().parse((await api(page, "/devices")).body);
  const pending = list.find((d) => d.status === "pending")!;
  expect(pending).toBeTruthy();
  await expect(newPage.getByLabel("この端末の承認ID")).toHaveValue(pending.id);
  expect((await api(newPage, `/devices/${pending.id}/approve`, {})).status).toBe(403);
  await copyPasskey(otherAuth, auth);
  await page.getByRole("button", { name: "設定とセキュリティ", exact: true }).click();
  await page.getByRole("button", { name: "端末管理", exact: true }).click();
  const approve = page.getByRole("button", { name: "承認", exact: true });
  await expect(approve).toBeDisabled();
  await page.getByLabel("新しい端末の承認ID").fill(pending.id);
  await approve.click();
  await expect(page.getByText("端末を更新しました", { exact: true })).toBeVisible();
  await copyPasskey(auth, otherAuth);
  expect((await api(page, `/devices/${pending.id}/approve`, {})).status).toBe(404);
  await page.getByRole("button", { name: "閉じる", exact: true }).click();
  await newPage.getByRole("button", { name: "端末の承認を確認する", exact: true }).click();
  await expect(newPage.getByRole("heading", { name: "保管庫を解除", exact: true })).toBeVisible();
  await expect(newPage.getByLabel("ページタイトル")).not.toBeVisible();
  const pageSockets: string[] = [];
  newPage.on("websocket", (socket) => pageSockets.push(socket.url()));
  await newPage.getByLabel("マスターパスワード", { exact: true }).fill(master);
  await newPage.getByRole("button", { name: "保管庫を解除", exact: true }).click();
  await expect(newPage.getByLabel("ページタイトル")).toHaveValue("Cross-device secret");
  await expect(newPage.locator(".bn-editor")).toBeVisible();
  await expect
    .poll(() => pageSockets.some((url) => /\/api\/pages\/[^/]+\/socket$/.test(url)))
    .toBe(true);
  await page.locator(".bn-editor").press("ControlOrMeta+End");
  await page.locator(".bn-editor").press("Enter");
  await page.keyboard.type("shared paragraph:");
  await expect(newPage.locator(".bn-editor")).toContainText("shared paragraph:");
  await second.setOffline(true);
  await newPage.getByLabel("ページタイトル").fill("Offline second edit");
  await newPage.locator(".bn-block-content").filter({ hasText: "shared paragraph:" }).click();
  await newPage.keyboard.press("End");
  await newPage.keyboard.type(" second offline contribution");
  await newPage.getByRole("button", { name: "変更履歴", exact: true }).click();
  await newPage.getByRole("button", { name: "閉じる", exact: true }).click();
  await page.getByLabel("ページタイトル").fill("First device edit");
  await page.locator(".bn-block-content").filter({ hasText: "shared paragraph:" }).click();
  await page.keyboard.press("End");
  await page.keyboard.type(" first live contribution");
  await page.locator(".sync-button").click();
  await expect(page.locator(".sync-button")).toContainText("同期済み");
  await second.setOffline(false);
  for (const device of [page, newPage]) {
    await expect(device.locator(".bn-editor")).toContainText("second offline contribution");
    await expect(device.locator(".bn-editor")).toContainText("first live contribution");
    await expect(device.getByRole("button", { name: "1件の競合", exact: true })).toHaveCount(0);
    const paragraph = device.locator(".bn-block-content").filter({ hasText: "shared paragraph:" });
    await expect(paragraph).toHaveCount(1);
    await expect(paragraph).toContainText("second offline contribution");
    await expect(paragraph).toContainText("first live contribution");
  }
  await expect
    .poll(
      async () =>
        (await page.locator(".bn-editor").innerText()) ===
        (await newPage.locator(".bn-editor").innerText()),
    )
    .toBe(true);
  await expect
    .poll(
      async () =>
        (await newPage.getByLabel("ページタイトル").inputValue()) ===
        (await page.getByLabel("ページタイトル").inputValue()),
    )
    .toBe(true);
  for (const device of [page, newPage])
    await expect(device.locator(".sync-button")).toContainText("同期済み");
  const converged = pullSchema.parse((await api(page, "/sync?cursor=0")).body).cursor;
  // Wait past the save debounce to detect remote updates being sent back as local edits.
  await page.waitForTimeout(1200);
  expect(pullSchema.parse((await api(page, "/sync?cursor=0")).body).cursor).toBe(converged);
  await newPage.getByRole("button", { name: "ページを追加", exact: true }).click();
  await newPage.getByLabel("ページタイトル").fill("Another page");
  const secondTitles = newPage.locator(".page-tree .page-link > span:nth-child(2)");
  const beforeMove = await secondTitles.allTextContents();
  await newPage
    .locator(".page-tree .page-link")
    .first()
    .dragTo(newPage.locator(".page-tree .page-link").nth(1), { targetPosition: { x: 60, y: 25 } });
  await expect(secondTitles).toHaveText(beforeMove.toReversed());
  await newPage.locator(".sync-button").click();
  await expect(newPage.locator(".sync-button")).toContainText("同期済み");
  await page.locator(".sync-button").click();
  await expect(page.locator(".page-tree .page-link > span:nth-child(2)")).toHaveText(
    beforeMove.toReversed(),
  );
  expect((await api(page, `/devices/${pending.id}/revoke`, {})).status).toBe(200);
  expect((await api(newPage, "/sync?cursor=0")).status).toBe(401);
  await newPage.locator(".sync-button").click();
  await expect(newPage.getByRole("alert")).toContainText("パスキーでログイン");
  await newPage.getByRole("button", { name: "設定とセキュリティ", exact: true }).click();
  await newPage.getByRole("button", { name: "端末管理", exact: true }).click();
  await newPage.getByRole("button", { name: "パスキーでログイン", exact: true }).click();
  await expect(newPage.getByRole("button", { name: "承認状態を確認", exact: true })).toBeVisible();
  const updatedDevices = deviceSchema.array().parse((await api(page, "/devices")).body);
  expect(updatedDevices.find((d) => d.id === pending.id)?.status).toBe("revoked");
  const replacement = updatedDevices.find((d) => d.status === "pending")!;
  expect(replacement.id).not.toBe(pending.id);
  expect((await api(newPage, "/keys")).status).toBe(403);
  expect((await api(page, `/devices/${replacement.id}/approve`, {})).status).toBe(200);
  await newPage.getByRole("button", { name: "承認状態を確認", exact: true }).click();
  await expect(newPage.getByText("2個の有効なセッション", { exact: true })).toBeVisible();
  await newPage.getByRole("button", { name: "閉じる", exact: true }).click();
  const anonymous = await browser.newContext();
  const anon = await anonymous.newPage();
  await anon.goto("/");
  expect(await api(anon, "/keys")).toMatchObject({
    status: 403,
    body: { error: "TURNSTILE_REQUIRED" },
  });
  expect(await api(anon, "/sync?cursor=0")).toMatchObject({
    status: 403,
    body: { error: "TURNSTILE_REQUIRED" },
  });
  const csrf = await page.request.post("/api/logout", {
    headers: {
      Origin: "https://evil.example",
      "Content-Type": "application/json",
      "X-Veylo-Request": "1",
    },
    data: {},
  });
  expect(csrf.status()).toBe(403);
  await createVault(anon);
  await passkey(anon);
  await register(anon);
  expect((await api(anon, "/sync", mutation)).status).toBe(404);
  expect((await api(anon, `/files/${asset.id}`)).status).toBe(404);
  expect((await api(anon, `/devices/${pending.id}/approve`, {})).status).toBe(404);
  const rotated = await rotateVault(bundle, bundle.vaults[0].id, master, recovery);
  const updated = await changePassword(rotated, master, "a new cloud master password");
  expect(
    (await api(page, "/keys", { bundle: updated, baseVersion: keyResponse.version })).status,
  ).toBe(200);
  expect(
    (await api(page, "/keys", { bundle: updated, baseVersion: keyResponse.version })).status,
  ).toBe(409);
  await expect(
    unlock(
      keyBundleSchema.parse(((await api(page, "/keys")).body as { bundle: unknown }).bundle),
      "a new cloud master password",
    ),
  ).resolves.toBeInstanceOf(Map);
  await second.close();
  await anonymous.close();
});
test("API は未認証・不正 Origin・不正 JSON を拒否する", async ({ page }) => {
  await page.goto("/");
  expect((await api(page, "/keys")).status).toBe(403);
  expect((await api(page, "/turnstile/verify", { token: "XXXX.DUMMY.TOKEN.XXXX" })).status).toBe(
    200,
  );
  expect((await api(page, "/keys")).status).toBe(401);
  const bad = await page.request.post("/api/auth/register/options", {
    headers: {
      Origin: "http://localhost:4317",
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
  await page.getByRole("button", { name: "鍵と復旧", exact: true }).click();
  await page.getByLabel("現在のマスターパスワード", { exact: true }).fill(master);
  await page
    .getByLabel("新しいマスターパスワード（12文字以上）")
    .fill("updated very private password");
  await page.getByRole("button", { name: "パスワードを変更", exact: true }).click();
  await expect(page.locator('p[role="status"]')).toContainText("パスワードを変更しました");
  await page.getByRole("button", { name: "閉じる", exact: true }).click();
  await page.getByRole("button", { name: "ロック", exact: true }).click();
  await page.getByRole("button", { name: "復旧キーで解除する", exact: true }).click();
  await page.getByLabel("復旧キー", { exact: true }).fill(recovery);
  await page.getByRole("button", { name: "保管庫を解除", exact: true }).click();
  await expect(page.getByLabel("ページタイトル")).toHaveValue("使い方");
  await page.getByRole("button", { name: "設定とセキュリティ", exact: true }).click();
  await page.getByRole("button", { name: "鍵と復旧", exact: true }).click();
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
  await page.getByRole("button", { name: "テーマ切り替え" }).click();
  await expect(page.locator(".app")).toHaveClass(/dark/);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.getByRole("button", { name: "メニュー", exact: true }).click();
  await expect(page.getByRole("button", { name: "設定とセキュリティ", exact: true })).toBeVisible();
});
test("5分間の無操作で保管庫をロックする", async ({ page }) => {
  await page.clock.install();
  await createVault(page);
  await page.clock.fastForward(301000);
  await expect(page.getByRole("heading", { name: "保管庫を解除", exact: true })).toBeVisible();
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

test("旧保管庫はメモだけを表示し、旧暗号文をバックアップに保持する", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "暗号化バックアップから復元", exact: true }).click();
  await page
    .getByLabel("バックアップファイル")
    .setInputFiles(fileURLToPath(new URL("../fixtures/legacy-backup.json", import.meta.url)));
  await page
    .getByRole("dialog")
    .getByLabel("マスターパスワード", { exact: true })
    .fill("legacy test master password");
  await page.getByRole("button", { name: "検証して復元", exact: true }).click();
  await expect(page.getByLabel("ページタイトル")).toHaveValue("旧メモ");
  await expect(page.getByRole("navigation", { name: "ページ一覧" })).not.toContainText(
    "旧ログイン",
  );
  await expect(page.getByRole("navigation", { name: "保管庫" })).not.toContainText("パスワード");
  await expect(page.getByLabel("サービス名")).toHaveCount(0);
  await page.getByLabel("ページタイトル").fill("更新した旧メモ");
  await page.getByRole("button", { name: "設定とセキュリティ", exact: true }).click();
  await page.getByLabel("マスターパスワードで確認").fill("legacy test master password");
  const downloading = page.waitForEvent("download");
  await page.getByRole("button", { name: "バックアップを書き出す", exact: true }).click();
  const path = await (await downloading).path();
  const exported = await verifyBackup(
    JSON.parse(await readFile(path!, "utf8")),
    "legacy test master password",
  );
  expect(exported.backup.items).toHaveLength(2);
  const retiredVault = legacyBackup.bundle.vaults.find((v) => v.kind !== "notes")!;
  expect(exported.backup.items.find((i) => i.vaultId === retiredVault.id)).toEqual(
    legacyBackup.items.find((i) => i.vaultId === retiredVault.id),
  );
  await page.getByRole("button", { name: "閉じる", exact: true }).click();
  await page.getByRole("button", { name: "ロック", exact: true }).click();
  await page.getByLabel("マスターパスワード", { exact: true }).fill("legacy test master password");
  await page.getByRole("button", { name: "保管庫を解除", exact: true }).click();
  await expect(page.getByLabel("ページタイトル")).toHaveValue("更新した旧メモ");
});

test("検索ボックスまでのサイドバー上部・タグ・下部操作を固定し、一覧だけをスクロールする", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 1200 });
  await createVault(page);
  const initialHeight = await page
    .locator(".page-tree")
    .evaluate((element) => element.clientHeight);
  await page.setViewportSize({ width: 1440, height: 1500 });
  const expandedHeight = await page
    .locator(".page-tree")
    .evaluate((element) => element.clientHeight);
  expect(expandedHeight).toBeGreaterThanOrEqual(initialHeight + 290);
  for (const height of [720, 900]) {
    await page.setViewportSize({ width: 1440, height });
    const sidebar = await page.locator(".sidebar").evaluate((element) => ({
      height: element.clientHeight,
      scrollHeight: element.scrollHeight,
    }));
    expect(sidebar.scrollHeight).toBe(sidebar.height);
    if (height === 900)
      expect(
        await page.locator(".page-tree").evaluate((element) => element.clientHeight),
      ).toBeGreaterThanOrEqual(300);
  }
  await page.setViewportSize({ width: 1440, height: 1200 });
  await page.addStyleTag({
    content: ".sidebar-scroll::-webkit-scrollbar{width:16px}",
  });
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: width === 1440 ? 1200 : 844 });
    if (width === 390) await page.getByRole("button", { name: "メニュー", exact: true }).click();
    const bounds = await page.evaluate((selector) => {
      const container = document.querySelector<HTMLElement>(selector)!;
      const child = container.firstElementChild!;
      const fixedBounds = () =>
        [".sidebar-header", ".sidebar-search", ".sidebar-tags", ".sidebar-bottom"].map(
          (selector) => {
            const rect = document.querySelector(selector)!.getBoundingClientRect();
            return { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
          },
        );
      const measure = () => {
        const rect = child.getBoundingClientRect();
        return {
          width: rect.width,
          x: rect.x,
          clientWidth: container.clientWidth,
          overflow: container.scrollHeight > container.clientHeight,
          gutter:
            container.offsetWidth -
            container.clientWidth -
            parseFloat(getComputedStyle(container).borderRightWidth) -
            parseFloat(getComputedStyle(container).borderLeftWidth),
        };
      };
      const before = measure();
      const fixedBefore = fixedBounds();
      const initialY = child.getBoundingClientRect().y;
      const filler = document.createElement("div");
      filler.style.cssText = "height:3000px;flex-shrink:0";
      container.querySelector(".page-tree")!.appendChild(filler);
      const after = measure();
      container.scrollTop = 200;
      const scrolledY = child.getBoundingClientRect().y;
      const fixedAfter = fixedBounds();
      filler.remove();
      const restored = measure();
      return { before, after, restored, fixedBefore, fixedAfter, initialY, scrolledY };
    }, ".sidebar-scroll");
    expect(bounds.before.overflow).toBe(false);
    expect(bounds.after.overflow).toBe(true);
    expect(bounds.after.gutter).toBeGreaterThan(0);
    expect(bounds.after.width).toBe(bounds.before.width);
    expect(bounds.after.x).toBe(bounds.before.x);
    expect(bounds.after.clientWidth).toBe(bounds.before.clientWidth);
    expect(bounds.restored.width).toBe(bounds.before.width);
    expect(bounds.restored.x).toBe(bounds.before.x);
    expect(bounds.fixedAfter).toEqual(bounds.fixedBefore);
    expect(bounds.scrolledY).toBe(bounds.initialY - 200);
  }
});

test("サイドバーの幅をドラッグ・キーで変更し、再読み込み後も保持する", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await createVault(page);
  const handle = page.getByRole("separator", { name: "サイドバーの幅を変更" });
  const width = () =>
    page.locator(".sidebar").evaluate((element) => element.getBoundingClientRect().width);
  const before = await width();
  const rect = (await handle.boundingBox())!;
  await page.mouse.move(rect.x + rect.width / 2, rect.y + 100);
  await page.mouse.down();
  await page.mouse.move(rect.x + rect.width / 2 + 120, rect.y + 100, { steps: 12 });
  await page.mouse.up();
  await expect.poll(width).toBeCloseTo(before + 120, 0);
  await handle.focus();
  await handle.press("Home");
  await expect.poll(width).toBe(200);
  await handle.press("End");
  await expect.poll(width).toBeCloseTo(1440 * 0.45, 0);
  const saved = await width();
  await page.reload();
  await page.getByLabel("マスターパスワード", { exact: true }).fill(master);
  await page.getByRole("button", { name: "保管庫を解除", exact: true }).click();
  await expect.poll(width).toBeCloseTo(saved, 0);
  await page.setViewportSize({ width: 800, height: 900 });
  await expect.poll(width).toBeLessThanOrEqual(360);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(handle).toBeHidden();
  await page.getByRole("button", { name: "メニュー", exact: true }).click();
  await expect(page.locator(".sidebar")).toBeVisible();
  await expect.poll(width).toBe(320);
});

test("階層を開閉し、親子関係を保ってページ順を変更・保存する", async ({ page }) => {
  await createVault(page);
  await page.getByLabel("ページタイトル").fill("親ページA");
  await page.getByRole("button", { name: "ページを追加", exact: true }).click();
  await page.getByLabel("ページタイトル").fill("親ページB");
  await page.getByRole("button", { name: "ページを追加", exact: true }).click();
  await page.getByLabel("ページタイトル").fill("子ページA");
  await page.getByRole("button", { name: /^親ページ / }).click();
  await page.getByPlaceholder("親ページを検索", { exact: true }).fill("親ページA");
  await page.getByRole("option", { name: "親ページA", exact: true }).click();
  await page.getByRole("button", { name: "ページを追加", exact: true }).click();
  await page.getByLabel("ページタイトル").fill("親ページC");
  const row = (title: string) => page.locator(".page-tree .page-link").filter({ hasText: title });
  const titles = page.locator(".page-tree .page-link > span:nth-child(2)");
  await expect(titles).toHaveText(["親ページA", "子ページA", "親ページB", "親ページC"]);
  await row("親ページC").dragTo(row("親ページA"), { targetPosition: { x: 60, y: 4 } });
  await expect(titles).toHaveText(["親ページC", "親ページA", "子ページA", "親ページB"]);
  const parentPadding = await row("親ページA").evaluate((element) =>
    parseFloat(getComputedStyle(element).paddingLeft),
  );
  const childPadding = await row("子ページA").evaluate((element) =>
    parseFloat(getComputedStyle(element).paddingLeft),
  );
  expect(childPadding).toBeGreaterThan(parentPadding);
  await page.getByRole("button", { name: "親ページAの子ページを折りたたむ", exact: true }).click();
  await expect(row("子ページA")).toHaveCount(0);
  await page.getByLabel("ページを検索").fill("子ページA");
  await expect(row("子ページA")).toBeVisible();
  await page.getByLabel("ページを検索").fill("");
  await expect(row("子ページA")).toHaveCount(0);
  await page.getByRole("button", { name: "親ページAの子ページを展開", exact: true }).click();
  await row("親ページB").focus();
  await row("親ページB").press("Alt+ArrowUp");
  await expect(titles).toHaveText(["親ページC", "親ページB", "親ページA", "子ページA"]);
  await row("親ページA").click();
  await page.getByLabel("ページタイトル").fill("親ページA更新");
  const expected = ["親ページC", "親ページB", "親ページA更新", "子ページA"];
  await expect(titles).toHaveText(expected);
  await page.getByRole("button", { name: "ロック", exact: true }).click();
  await page.getByLabel("マスターパスワード", { exact: true }).fill(master);
  await page.getByRole("button", { name: "保管庫を解除", exact: true }).click();
  await expect(titles).toHaveText(expected);
  await page.reload();
  await page.getByLabel("マスターパスワード", { exact: true }).fill(master);
  await page.getByRole("button", { name: "保管庫を解除", exact: true }).click();
  await expect(titles).toHaveText(expected);
});

test("Notion ZIPをオフラインで取り込み、階層・内部リンク・表・添付を編集して再解除できる", async ({
  page,
  context,
}) => {
  await createVault(page);
  await page.getByRole("button", { name: "Notionからインポート", exact: true }).click();
  const input = page.getByLabel("Notionエクスポートファイル");
  await expect(input).toBeVisible();
  await context.setOffline(true);
  await input.setInputFiles({
    name: "notion.zip",
    mimeType: "application/zip",
    buffer: Buffer.from(notionZip()),
  });
  await expect(
    page.getByText("4ページ・2件の添付を追加します。既存のページは変更しません。", { exact: true }),
  ).toBeVisible();
  await page.getByRole("button", { name: "インポート", exact: true }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page.getByLabel("ページタイトル")).toHaveValue("仕事");
  await expect(page.locator(".page-tree")).toContainText("使い方");
  await expect(page.locator(".page-tree .page-link")).toHaveCount(5);
  await page.getByRole("link", { name: "子ページ", exact: true }).click();
  await expect(page.getByLabel("ページタイトル")).toHaveValue("子ページ");
  await expect(page.getByRole("button", { name: /^親ページ / })).toHaveText("仕事");
  await expect(page.locator(".bn-editor")).toContainText("const answer = 42;");
  await expect
    .poll(() =>
      page
        .locator(".bn-editor img")
        .first()
        .evaluate((img) => (img as HTMLImageElement).naturalWidth),
    )
    .toBe(1);
  await page.getByRole("link", { name: "親ページ", exact: true }).click();
  await expect(page.getByLabel("ページタイトル")).toHaveValue("仕事");
  const download = page.waitForEvent("download");
  await page.getByRole("link", { name: "資料", exact: true }).click();
  const downloaded = await download;
  expect(await readFile((await downloaded.path())!, "utf8")).toContain("Notion attachment test");
  await page.locator(".page-tree .page-link").filter({ hasText: "タスク" }).click();
  await expect(page.locator(".bn-editor table")).toContainText("タスク, 1");
  await expect(page.locator(".bn-editor table")).toContainText("一行目");
  await page.getByLabel("ページタイトル").fill("取り込み後の編集");
  await page.getByRole("button", { name: "ロック", exact: true }).click();
  await page.getByLabel("マスターパスワード", { exact: true }).fill(master);
  await page.getByRole("button", { name: "保管庫を解除", exact: true }).click();
  await page.locator(".page-tree .page-link").filter({ hasText: "取り込み後の編集" }).click();
  await expect(page.locator(".bn-editor table")).toContainText("タスク, 1");
  await context.setOffline(false);
});

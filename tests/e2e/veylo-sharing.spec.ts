import { readFile } from "node:fs/promises";
import type { Page, BrowserContext, Request } from "@playwright/test";
import { test, expect } from "@playwright/test";
import * as v from "valibot";
import { pullSchema, workspaceSchema } from "../../packages/shared/src/index";
import {
  registerFixtureHooks,
  createVault,
  human,
  api,
  newClientContext,
  passkey,
  register,
  runSyncStatusAction,
  unlockPasskey,
} from "../fixtures/browser/veylo.fixture";
import { notionZip } from "../fixtures/notion-export";
import { requireValue } from "../fixtures/required";
registerFixtureHooks();
test("ワークスペースを作成・切り替え・招待し、別アカウントで共有編集できる", async ({
  page,
  browser,
}) => {
  test.setTimeout(120000);
  page.setDefaultTimeout(15000);
  const memberContext = await newClientContext(browser);
  const member = await memberContext.newPage();
  try {
    const { personalId, sharedId, sharedURL, link } = await publishWorkspaceInvitation(page);
    const memberRecovery = await joinAndEditSharedWorkspace({
      member,
      sharedId,
      link,
      page,
      personalId,
    });
    await revokeAndRenewWorkspaceInvitation({
      page,
      sharedURL,
      memberContext,
      member,
      memberRecovery,
      sharedId,
    });
  } finally {
    await memberContext.close();
  }
});

async function openWorkspaceSettings(page: Page) {
  await page.getByRole("button", { name: /^ワークスペースを切り替え / }).click();
  await page.getByRole("button", { name: "ワークスペースの設定", exact: true }).click();
}

async function publishWorkspaceInvitation(page: Page) {
  const recovery = await createVault(page);
  await passkey(page);
  await human(page);
  await register(page, recovery);
  const personalId = requireValue(
    v
      .parse(v.array(workspaceSchema), (await api(page, "/workspaces")).body)
      .find((workspace) => !workspace.access),
  ).id;
  await page.getByLabel("ページタイトル").fill("所有者の個人メモ");
  await openWorkspaceSettings(page);
  await page.getByLabel("ワークスペース名", { exact: true }).fill("個人ノート");
  await page.getByRole("button", { name: "名前を保存", exact: true }).click();
  await expect(page.locator('button[aria-label^="ワークスペースを切り替え"]')).toHaveText(
    "個人ノート",
  );
  await page.getByLabel("新しいワークスペース名").fill("チームA");
  await page.getByRole("button", { name: "ワークスペースを作成", exact: true }).click();
  await expect(page.locator('button[aria-label^="ワークスペースを切り替え"]')).toHaveText(
    "チームA",
  );
  const sharedId = requireValue(
    v
      .parse(v.array(workspaceSchema), (await api(page, "/workspaces")).body)
      .find((workspace) => workspace.id !== personalId),
  ).id;
  await page.getByRole("button", { name: "閉じる", exact: true }).click();
  await page.getByRole("button", { name: "ページを追加", exact: true }).click();
  await page.getByLabel("ページタイトル").fill("共同メモ");
  const sharedURL = page.url();
  expect(new URL(sharedURL).pathname).toMatch(new RegExp(`^/${sharedId}/pages/[0-9a-f-]{36}$`));
  await page.locator(".bn-editor").click();
  await page.keyboard.type("[] Shared text");
  await expect(page.getByRole("checkbox", { name: "Shared text", exact: true })).toBeEnabled();
  await openWorkspaceSettings(page);
  await page.getByLabel("新しいワークスペース名").fill("チームB");
  await page.getByRole("button", { name: "ワークスペースを作成", exact: true }).click();
  await expect(page.locator('button[aria-label^="ワークスペースを切り替え"]')).toHaveText(
    "チームB",
  );
  await page.getByRole("button", { name: "閉じる", exact: true }).click();
  await expect(page.getByRole("navigation", { name: "ページ一覧" })).not.toContainText("共同メモ");
  await page.getByRole("button", { name: /^ワークスペースを切り替え / }).click();
  await page.getByPlaceholder("ワークスペースを検索", { exact: true }).fill("ームA");
  await expect(page.getByRole("option", { name: "チームB", exact: true })).toHaveCount(0);
  await page.getByRole("option", { name: "チームA", exact: true }).click();
  await expect(page.getByLabel("ページタイトル")).toHaveValue("共同メモ");
  await openWorkspaceSettings(page);
  const link = await issueInvitation(page);
  await page.getByRole("button", { name: "閉じる", exact: true }).click();
  return { personalId, sharedId, sharedURL, link };
}

async function issueInvitation(page: Page) {
  await page.getByRole("button", { name: "招待リンクを発行", exact: true }).click();
  return page.getByRole("textbox", { name: "招待リンク", exact: true }).inputValue();
}

async function acceptInvitation(page: Page, link: string) {
  const url = new URL(link);
  const [id, token, secret] = url.hash.slice("#invite=".length).split(".");
  expect(url.pathname).toBe("/");
  expect(url.search).toBe("");
  const requests: Request[] = [];
  const record = (request: Request) => requests.push(request);
  page.on("request", record);
  try {
    await page.goto(link);
    await expect(page).toHaveURL(`${url.origin}/`);
    await expect(
      page.getByText("保管庫を開くとワークスペースへの参加を確認できます。"),
    ).toBeVisible();
    await page.getByRole("button", { name: "パスキーで開く", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "ワークスペースへの招待" });
    await expect(dialog).toBeVisible();
    expect(requests.filter((request) => request.postData()?.includes(token))).toHaveLength(0);
    await dialog.getByRole("button", { name: "ワークスペースに参加", exact: true }).click();
    await expect(dialog).toBeHidden();
    expect(requests.filter((request) => request.postData()?.includes(token))).toHaveLength(2);
    expect(requests.every((r) => !r.url().includes(token) && !r.url().includes(secret))).toBe(true);
    expect(requests.every((r) => !r.postData()?.includes(secret))).toBe(true);
    return { id, token };
  } finally {
    page.off("request", record);
  }
}

async function joinAndEditSharedWorkspace({
  member,
  sharedId,
  link,
  page,
  personalId,
}: {
  member: Page;
  sharedId: string;
  link: string;
  page: Page;
  personalId: string;
}) {
  const memberRecovery = await createVault(member);
  await passkey(member);
  await human(member);
  await register(member, memberRecovery);
  expect((await api(member, `/sync?workspace=${sharedId}`)).status).toBe(404);
  const { id, token } = await acceptInvitation(member, link);
  await expect(member.locator('button[aria-label^="ワークスペースを切り替え"]')).toHaveText(
    "チームA",
  );
  await openWorkspaceSettings(member);
  await expect(member.getByLabel("ワークスペース名", { exact: true })).toBeDisabled();
  await member.getByRole("button", { name: "閉じる", exact: true }).click();
  await expect(member.getByLabel("ページタイトル")).toHaveValue("共同メモ");
  await expect(member.locator(".bn-editor")).toContainText("Shared text");
  await expect(member.getByLabel("ページタイトル")).toHaveAttribute("readonly", "");
  await expect(member.locator(".bn-editor")).toHaveAttribute("contenteditable", "false");
  const sharedTask = member.getByRole("checkbox", { name: "Shared text", exact: true });
  await expect(sharedTask).toBeDisabled();
  await expect(sharedTask).not.toBeChecked();
  await expect(member.getByRole("button", { name: "ページを追加", exact: true })).toHaveCount(0);
  await expect(member.getByRole("navigation", { name: "ページ一覧" })).not.toContainText(
    "所有者の個人メモ",
  );
  await member.getByRole("button", { name: "ページコメント" }).click();
  await expect(member.getByText("コメントはまだありません")).toBeVisible();
  await page.getByRole("button", { name: "ページコメント" }).click();
  await page.getByLabel("新しいコメント").fill("共同メモのレビュー");
  await page.getByRole("button", { name: "投稿", exact: true }).click();
  await expect(page.getByText("共同メモのレビュー", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "閉じる", exact: true }).click();
  await expect(member.getByText("共同メモのレビュー", { exact: true })).toBeVisible();
  await expect(member.getByLabel("新しいコメント")).toHaveCount(0);
  await member.getByRole("button", { name: "閉じる", exact: true }).click();
  await mentionViewer(page, member);
  await grantEditing(page, member);
  await expect(sharedTask).toBeEnabled();
  await sharedTask.check();
  await expect(page.getByRole("checkbox", { name: "Shared text", exact: true })).toBeChecked();
  await member.getByLabel("ページタイトル").fill("メンバーによる編集");
  await expect(page.getByLabel("ページタイトル")).toHaveValue("メンバーによる編集");
  const rows = v.parse(v.array(workspaceSchema), (await api(member, "/workspaces")).body);
  const joined = requireValue(rows.find((w) => w.id === sharedId));
  expect(
    (
      await api(
        member,
        `/workspaces/${sharedId}`,
        { metadata: joined.metadata, keyVersion: 1 },
        "PUT",
      )
    ).status,
  ).toBe(403);
  expect(
    (await api(member, "/workspaces/join", { id, token, access: joined.access, keyVersion: 1 }))
      .status,
  ).toBe(409);
  const personalEvents = v.parse(pullSchema, (await api(member, "/sync?cursor=0")).body).events;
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
  return memberRecovery;
}

async function mentionViewer(owner: Page, member: Page) {
  await member.getByRole("button", { name: "設定とセキュリティ", exact: true }).click();
  await member.getByRole("tab", { name: "アカウントと端末" }).click();
  await member.getByLabel("アカウント表示名", { exact: true }).fill("共同閲覧者");
  await member.getByRole("button", { name: "表示名を保存" }).click();
  await expect(member.getByText(/へプロフィールを反映しました/)).toBeVisible();
  await member.getByRole("button", { name: "閉じる", exact: true }).click();
  await openWorkspaceSettings(owner);
  await expect(owner.getByRole("combobox", { name: "共同閲覧者 の権限" })).toBeVisible();
  await owner.getByRole("button", { name: "閉じる", exact: true }).click();
  await owner.locator(".bn-editor").click();
  await owner.keyboard.press("ControlOrMeta+End");
  await owner.keyboard.press("Enter");
  await owner.keyboard.type("@共同");
  const notification = owner.waitForRequest("**/api/push/mention");
  await owner.getByRole("option", { name: /共同閲覧者.*閲覧のみ/ }).click();
  await expect(owner.locator(".bn-page-mention")).toHaveText("@共同閲覧者");
  await expect(member.locator(".bn-page-mention")).toHaveText("@共同閲覧者");
  const payload = v.parse(
    v.strictObject({ workspaceId: v.string(), pageId: v.string(), userId: v.string() }),
    (await notification).postDataJSON(),
  );
  expect(new URL(owner.url()).pathname).toBe(`/${payload.workspaceId}/pages/${payload.pageId}`);
}

async function grantEditing(owner: Page, member: Page) {
  await openWorkspaceSettings(owner);
  await owner.getByRole("combobox", { name: / の権限$/ }).selectOption("editor");
  await expect(owner.getByText("メンバーの権限を変更しました", { exact: true })).toBeVisible();
  await owner.getByRole("button", { name: "閉じる", exact: true }).click();
  await runSyncStatusAction(member);
  await expect(member.getByLabel("ページタイトル")).toBeEditable();
  await expect(member.locator(".bn-editor")).toHaveAttribute("contenteditable", "true");
}

async function revokeAndRenewWorkspaceInvitation({
  page,
  sharedURL,
  memberContext,
  member,
  memberRecovery,
  sharedId,
}: {
  page: Page;
  sharedURL: string;
  memberContext: BrowserContext;
  member: Page;
  memberRecovery: string;
  sharedId: string;
}) {
  await page.goto(sharedURL);
  await page.getByRole("button", { name: "パスキーで開く", exact: true }).click();
  await expect(page.locator('button[aria-label^="ワークスペースを切り替え"]')).toHaveText(
    "チームA",
  );
  await expect(page.getByLabel("ページタイトル")).toHaveValue("メンバーによる編集");
  await memberContext.setOffline(true);
  await member.getByRole("button", { name: "ロック", exact: true }).click();
  await member.getByText("別の方法を使用", { exact: true }).click();
  await member.getByRole("button", { name: "アクセスを回復する", exact: true }).click();
  await member.getByLabel("復旧キー", { exact: true }).fill(memberRecovery);
  await member.getByRole("button", { name: "保管庫を解除", exact: true }).click();
  await expect(member.getByLabel("ページタイトル")).toHaveValue("メンバーによる編集");
  await openWorkspaceSettings(page);
  await page.getByRole("button", { name: "全員への共有を停止して鍵を更新", exact: true }).click();
  await expect(
    page.getByRole("status").filter({ hasText: "共有を停止して鍵を更新しました" }),
  ).toBeVisible();
  await page.getByRole("button", { name: "閉じる", exact: true }).click();
  await expect(page.locator(".bn-page-mention")).toHaveText("@メンバー");
  await page.getByLabel("ページタイトル").fill("共有停止後のメモ");
  await expect
    .poll(async () =>
      v
        .parse(pullSchema, (await api(page, `/sync?workspace=${sharedId}`)).body)
        .events.some((event) => event.item.keyVersion === 2),
    )
    .toBe(true);
  await expect(member.getByLabel("ページタイトル")).toHaveValue("メンバーによる編集");
  await memberContext.setOffline(false);
  await expect(member.locator('button[aria-label^="ワークスペースを切り替え"]')).not.toHaveText(
    "チームA",
  );
  expect((await api(member, `/sync?workspace=${sharedId}`)).status).toBe(404);
  await openWorkspaceSettings(page);
  const renewed = await issueInvitation(page);
  await page.getByRole("button", { name: "閉じる", exact: true }).click();
  await openWorkspaceSettings(member);
  await member
    .getByLabel("受け取った招待リンクまたはコード")
    .fill(new URL(renewed).hash.slice("#invite=".length));
  await member.getByRole("button", { name: "ワークスペースに参加", exact: true }).click();
  await expect(member.locator('button[aria-label^="ワークスペースを切り替え"]')).toHaveText(
    "チームA",
  );
  await member.getByRole("button", { name: "閉じる", exact: true }).click();
  await expect(member.getByLabel("ページタイトル")).toHaveValue("共有停止後のメモ");
}

const click = (client: Page, name: string) =>
  client.getByRole("button", { name, exact: true }).click();

test("端末別配布に移行後、別アカウントの署名済み参加要求を承認して過去のメモを開ける", async ({
  page,
  browser,
}) => {
  test.setTimeout(120000);
  const guestContext = await newClientContext(browser);
  try {
    const guest = await guestContext.newPage();
    await setupSharedWorkspace(page, guest);
    await click(page, "閉じる");
    await click(page, "ページを追加");
    await page.getByLabel("ページタイトル").fill("参加前のメモ");
    await runSyncStatusAction(page);
    await openWorkspaceSettings(page);
    if (test.info().config.configFile?.endsWith("playwright.functional-preview.config.ts")) {
      await expect(page.getByText("メンバーを維持して鍵を更新", { exact: true })).toHaveCount(0);
      await expect(guest.getByText("端末別の招待に応答", { exact: true })).toHaveCount(0);
      return;
    }
    const response = await signAdmission(page, guest);
    // The first submit never reaches D1. Reopen settings without exchanging new codes.
    const rotation = "**/api/workspaces/*/rotate";
    await page.route(
      rotation,
      (route) => route.fulfill({ status: 500, json: { error: "TIMEOUT" } }),
      { times: 1 },
    );
    const failed = page.waitForResponse(rotation);
    await click(page, "本人を照合して参加と履歴共有を承認");
    expect((await failed).status()).toBe(500);
    await expect(
      page.getByRole("button", { name: "本人を照合して参加と履歴共有を承認" }),
    ).toBeEnabled();
    await click(page, "閉じる");
    await openWorkspaceSettings(page);
    await page.getByText("端末を指定して招待", { exact: true }).click();
    await click(page, "招待コードを発行（10分間有効）");
    await expect(page.getByLabel("参加者の全承認済み端末の署名済みコード")).toHaveValue(response);
    await click(page, "前回の参加承認を再試行");
    await expect(
      page.getByText("参加を承認して共有鍵を更新しました", { exact: true }),
    ).toBeVisible();
    await click(guest, "閉じる");
    await runSyncStatusAction(guest);
    await guest.getByRole("button", { name: /^ワークスペースを切り替え / }).click();
    await guest.getByRole("option", { name: "端末別共有", exact: true }).click();
    await expect(guest.getByLabel("ページタイトル")).toHaveValue("参加前のメモ");
    await expect(guest.getByLabel("ページタイトル")).not.toBeEditable();
  } finally {
    await guestContext.close();
  }
});

async function setupSharedWorkspace(page: Page, guest: Page) {
  for (const client of [page, guest]) {
    const recovery = await createVault(client);
    await passkey(client);
    await register(client, recovery);
    await openWorkspaceSettings(client);
  }
  await page.getByLabel("新しいワークスペース名").fill("端末別共有");
  await click(page, "ワークスペースを作成");
  await expect(page.locator('button[aria-label^="ワークスペースを切り替え"]')).toHaveText(
    "端末別共有",
  );
}

async function signAdmission(page: Page, guest: Page, role: "viewer" | "editor" = "viewer") {
  await click(page, "メンバーを維持して鍵を更新");
  await click(page, "配布先を確認");
  await click(page, "パスキーで確認して鍵を更新");
  await page.getByText("端末を指定して招待", { exact: true }).click();
  if (role === "editor") await page.getByLabel("参加時の権限").selectOption(role);
  await click(page, "招待コードを発行（10分間有効）");
  const offer = await page.getByLabel("参加者に渡す招待コード").inputValue();
  await guest.getByText("端末別の招待に応答", { exact: true }).click();
  await guest.getByLabel("所有者から受け取った招待コード").fill(offer);
  await click(guest, "所有者を照合して参加要求に署名");
  const response = await guest.getByLabel("所有者に返す署名済みコード").inputValue();
  await page.getByLabel("参加者の全承認済み端末の署名済みコード").fill(response);

  return response;
}

async function saveOfflineDrafts(guest: Page) {
  await click(guest, "閉じる");
  await click(guest, "設定とセキュリティ");
  await click(guest, "Markdown・Obsidian・Notionからインポート");
  await expect(guest.getByLabel("Markdown・Obsidian・Notionファイル")).toBeVisible();
  await guest.context().setOffline(true);
  await guest.getByLabel("Markdown・Obsidian・Notionファイル").setInputFiles({
    name: "notion.zip",
    mimeType: "application/zip",
    buffer: Buffer.from(notionZip()),
  });
  await click(guest, "インポート");
  await expect(guest.getByLabel("ページタイトル")).toHaveValue("仕事");
  await guest.getByLabel("ページタイトル").fill("旧版オフライン作業");
  await guest.getByLabel("ページタイトル").blur();
}

async function verifyPersonalCopy(guest: Page) {
  await click(guest, "個人保管庫へコピー");
  await expect(guest.getByText(/下書きを個人保管庫へコピーしました/)).toBeVisible();
  await click(guest, "閉じる");
  await guest.getByRole("button", { name: /^ワークスペースを切り替え / }).click();
  await guest.getByRole("option").filter({ hasNotText: "端末別共有" }).first().click();
  await expect(guest.locator('button[aria-label^="ワークスペースを切り替え"]')).not.toHaveText(
    "端末別共有",
  );
  await expect(async () => {
    await guest.getByTestId("page-link").filter({ hasText: "旧版オフライン作業" }).click();
    await expect(guest.getByLabel("ページタイトル")).toHaveValue("旧版オフライン作業", {
      timeout: 1200,
    });
  }).toPass({ timeout: 9000 });
  await expect(guest.locator(".bn-editor")).toContainText("移行テストの本文");
  const download = guest.waitForEvent("download");
  await guest.getByRole("link", { name: "資料", exact: true }).click();
  expect(await readFile(await (await download).path(), "utf8")).toContain("Notion attachment test");
  await guest.getByTestId("page-link").filter({ hasText: "子ページ" }).click();
  await expect
    .poll(() =>
      guest
        .locator(".bn-editor img")
        .first()
        .evaluate((img) => (img instanceof HTMLImageElement ? img.naturalWidth : 0)),
    )
    .toBe(1);
}

test("共有停止中のオフライン下書きと添付は再参加後も自動送信せず個人保管庫へ救出できる", async ({
  page,
  browser,
}) => {
  test.setTimeout(120000);
  const ctx = await newClientContext(browser);
  try {
    const guest = await ctx.newPage();
    page.setDefaultTimeout(15000);
    guest.setDefaultTimeout(15000);
    const preview = test
      .info()
      .config.configFile?.endsWith("playwright.functional-preview.config.ts");
    await setupSharedWorkspace(page, guest);
    const shared = requireValue(
      v
        .parse(v.array(workspaceSchema), (await api(page, "/workspaces")).body)
        .find((w) => w.access),
    );
    await page.getByLabel("招待するメンバーの権限").selectOption("editor");
    const code = new URL(await issueInvitation(page)).hash.slice("#invite=".length);
    await joinByCode(guest, code);
    await saveOfflineDrafts(guest);
    await click(page, "全員への共有を停止して鍵を更新");
    await expect(page.getByText("共有を停止して鍵を更新しました", { exact: true })).toBeVisible();
    await ctx.setOffline(false);
    if (preview) {
      await guest.reload();
      await unlockPasskey(guest);
    }
    await expect(guest.locator('button[aria-label^="ワークスペースを切り替え"]')).not.toHaveText(
      "端末別共有",
    );
    await expect(guest.getByLabel("ページタイトル")).toHaveValue("使い方");
    await openWorkspaceSettings(guest);
    const held = guest.getByText(/未送信の下書き（ページ 4 件・添付 2 件/);
    await expect(held).toBeVisible();
    const uploads: string[] = [];
    guest.on("request", (r) => {
      if (r.url().includes("/api/files/") && r.method() === "PUT") uploads.push(r.method());
    });
    if (preview) {
      await joinByCode(guest, new URL(await issueInvitation(page)).hash.slice("#invite=".length));
    } else {
      await signAdmission(page, guest, "editor");
      await click(page, "本人を照合して参加と履歴共有を承認");
      await expect(
        page.getByText("参加を承認して共有鍵を更新しました", { exact: true }),
      ).toBeVisible();
    }
    await click(guest, "閉じる");
    await runSyncStatusAction(guest);
    if (!preview) {
      await guest.getByRole("button", { name: /^ワークスペースを切り替え / }).click();
      await guest.getByRole("option", { name: "端末別共有", exact: true }).click();
    }
    await openWorkspaceSettings(guest);
    await expect(held).toBeVisible();
    expect(await api(page, `/sync?workspace=${shared.id}&cursor=0`)).toMatchObject({
      status: 200,
      body: { events: [] },
    });
    expect(uploads).toEqual([]);
    await verifyPersonalCopy(guest);
  } finally {
    await ctx.close();
  }
});

async function joinByCode(guest: Page, code: string) {
  await guest.getByLabel("受け取った招待リンクまたはコード").fill(code);
  await click(guest, "ワークスペースに参加");
  await expect(guest.locator('button[aria-label^="ワークスペースを切り替え"]')).toHaveText(
    "端末別共有",
  );
}

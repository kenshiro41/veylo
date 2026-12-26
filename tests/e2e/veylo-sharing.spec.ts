import type { Page, BrowserContext, Request } from "@playwright/test";
import { test, expect } from "@playwright/test";
import * as v from "valibot";
import { pullSchema, workspaceSchema } from "../../packages/shared/src/index";
import {
  registerFixtureHooks,
  createVault,
  api,
  newClientContext,
  passkey,
  register,
  runSyncStatusAction,
} from "../fixtures/browser/veylo.fixture";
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

async function grantEditing(owner: Page, member: Page) {
  await openWorkspaceSettings(owner);
  await owner.getByRole("combobox", { name: /^アカウント / }).selectOption("editor");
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
    await click(page, "メンバーを維持して鍵を更新");
    await click(page, "配布先を確認");
    await click(page, "パスキーで確認して鍵を更新");
    await page.getByText("端末を指定して招待", { exact: true }).click();
    await click(page, "招待コードを発行（10分間有効）");
    const offer = await page.getByLabel("参加者に渡す招待コード").inputValue();
    await guest.getByText("端末別の招待に応答", { exact: true }).click();
    await guest.getByLabel("所有者から受け取った招待コード").fill(offer);
    await click(guest, "所有者を照合して参加要求に署名");
    const response = await guest.getByLabel("所有者に返す署名済みコード").inputValue();
    await page.getByLabel("参加者の全承認済み端末の署名済みコード").fill(response);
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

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
  await page.getByRole("button", { name: "ワークスペースの設定", exact: true }).click();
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
  await page.getByRole("button", { name: "ワークスペースの設定", exact: true }).click();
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
  await page.getByRole("button", { name: "ワークスペースの設定", exact: true }).click();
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
  await member.getByRole("button", { name: "ワークスペースの設定", exact: true }).click();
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
  await owner.getByRole("button", { name: "ワークスペースの設定", exact: true }).click();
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
  await page.getByRole("button", { name: "ワークスペースの設定", exact: true }).click();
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
  await page.getByRole("button", { name: "ワークスペースの設定", exact: true }).click();
  const renewed = await issueInvitation(page);
  await page.getByRole("button", { name: "閉じる", exact: true }).click();
  await member.getByRole("button", { name: "ワークスペースの設定", exact: true }).click();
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

import type { BrowserContext, Page, Request } from "@playwright/test";
import { expect, test } from "@playwright/test";
import * as v from "valibot";
import {
  isRecord,
  pageAwarenessEnvelopeSchema,
  workspaceSchema,
} from "../../packages/shared/src/index";
import {
  api,
  createVault,
  human,
  newClientContext,
  passkey,
  register,
  registerFixtureHooks,
  runSyncStatusAction,
} from "../fixtures/browser/veylo.fixture";
import { requireValue } from "../fixtures/required";

registerFixtureHooks();

type CapturedAwareness = { direction: "sent" | "received"; raw: string; data: unknown };

const awarenessFrameSchema = v.object({
  type: v.literal("awareness"),
  pageId: v.string(),
  keyVersion: v.number(),
  envelope: pageAwarenessEnvelopeSchema,
});

let memberContext: BrowserContext | undefined;

test.afterEach(async () => {
  const ctx = memberContext;
  memberContext = undefined;
  await ctx?.close();
});

test("共有ページのE2EEプレゼンス・カーソル同期と変更提案の権限・承認・却下が機能する", async ({
  page,
  browser,
}) => {
  test.setTimeout(120000);
  page.setDefaultTimeout(15000);

  const awarenessFrames = observeAwarenessFrames(page);
  const { sharedId, link } = await setupOwnerWorkspace(page);

  memberContext = await newClientContext(browser);
  const member = await memberContext.newPage();
  member.setDefaultTimeout(15000);
  await setupMemberAndJoin({ member, link, sharedId });

  await verifyPresenceAndCursorE2EE({ owner: page, member, awarenessFrames });
  await verifyViewerSuggestionPermissions({ owner: page, member });
  await promoteMemberToEditor({ owner: page, member });
  await verifyEditorSuggestionsAndReview({ owner: page, member });
});

function observeAwarenessFrames(page: Page): CapturedAwareness[] {
  const frames: CapturedAwareness[] = [];
  const record = (direction: "sent" | "received", payload: string | Buffer) => {
    const raw = typeof payload === "string" ? payload : payload.toString("utf8");
    try {
      const parsed: unknown = JSON.parse(raw);
      if (isRecord(parsed) && parsed.type === "awareness") {
        frames.push({ direction, raw, data: parsed });
      }
    } catch {
      // Ignore non-JSON WebSocket frames.
    }
  };
  page.on("websocket", (ws) => {
    if (!ws.url().includes("/api/sync/socket")) return;
    ws.on("framesent", ({ payload }) => record("sent", payload));
    ws.on("framereceived", ({ payload }) => record("received", payload));
  });
  return frames;
}

async function openWorkspaceSettings(page: Page) {
  await page.getByRole("button", { name: /^ワークスペースを切り替え / }).click();
  await page.getByRole("button", { name: "ワークスペースの設定", exact: true }).click();
}

async function setAccountDisplayName(page: Page, displayName: string, expectReflected: boolean) {
  await page.getByRole("button", { name: "設定とセキュリティ", exact: true }).click();
  await page.getByRole("tab", { name: "アカウントと端末" }).click();
  await page.getByLabel("アカウント表示名", { exact: true }).fill(displayName);
  await page.getByRole("button", { name: "表示名を保存" }).click();
  if (expectReflected) {
    await expect(page.getByText(/へプロフィールを反映しました/)).toBeVisible();
  } else {
    await expect(page.getByLabel("アカウント表示名", { exact: true })).toHaveValue(displayName);
  }
  await page.getByRole("button", { name: "閉じる", exact: true }).click();
}

async function setupOwnerWorkspace(owner: Page) {
  const recovery = await createVault(owner);
  await passkey(owner);
  await human(owner);
  await register(owner, recovery);

  const personalId = requireValue(
    v
      .parse(v.array(workspaceSchema), (await api(owner, "/workspaces")).body)
      .find((workspace) => !workspace.access),
  ).id;

  await openWorkspaceSettings(owner);
  await owner.getByLabel("新しいワークスペース名").fill("共同編集チーム");
  await owner.getByRole("button", { name: "ワークスペースを作成", exact: true }).click();
  await expect(owner.locator('button[aria-label^="ワークスペースを切り替え"]')).toHaveText(
    "共同編集チーム",
  );
  const sharedId = requireValue(
    v
      .parse(v.array(workspaceSchema), (await api(owner, "/workspaces")).body)
      .find((workspace) => workspace.id !== personalId),
  ).id;
  await owner.getByRole("button", { name: "招待リンクを発行", exact: true }).click();
  const link = await owner.getByRole("textbox", { name: "招待リンク", exact: true }).inputValue();
  await owner.getByRole("button", { name: "閉じる", exact: true }).click();

  await setAccountDisplayName(owner, "オーナー", true);

  await owner.getByRole("button", { name: "ページを追加", exact: true }).click();
  await owner.getByLabel("ページタイトル").fill("仕様レビュー");
  await owner.locator(".bn-editor").click();
  await owner.keyboard.type("初期仕様です");
  await expect(owner.locator(".bn-editor")).toContainText("初期仕様です");
  await runSyncStatusAction(owner);
  return { sharedId, link };
}

async function acceptInvitation(page: Page, link: string) {
  const url = new URL(link);
  const [, token, secret] = url.hash.slice("#invite=".length).split(".");
  const requests: Request[] = [];
  const record = (request: Request) => requests.push(request);
  page.on("request", record);
  try {
    await page.goto(link);
    await page.getByRole("button", { name: "パスキーで開く", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "ワークスペースへの招待" });
    await expect(dialog).toBeVisible();
    await dialog.getByRole("button", { name: "ワークスペースに参加", exact: true }).click();
    await expect(dialog).toBeHidden();
    expect(requests.every((r) => !r.url().includes(token) && !r.url().includes(secret))).toBe(true);
  } finally {
    page.off("request", record);
  }
}

async function setupMemberAndJoin({
  member,
  link,
  sharedId,
}: {
  member: Page;
  link: string;
  sharedId: string;
}) {
  const memberRecovery = await createVault(member);
  await passkey(member);
  await human(member);
  await register(member, memberRecovery);
  expect((await api(member, `/sync?workspace=${sharedId}`)).status).toBe(404);
  await acceptInvitation(member, link);
  await expect(member.locator('button[aria-label^="ワークスペースを切り替え"]')).toHaveText(
    "共同編集チーム",
  );
  await setAccountDisplayName(member, "メンバー花子", true);
  await expect(member.getByLabel("ページタイトル")).toHaveValue("仕様レビュー");
  await expect(member.locator(".bn-editor")).toContainText("初期仕様です");
  await expect(member.locator(".bn-editor")).toHaveAttribute("contenteditable", "false");
}

async function verifyPresenceAndCursorE2EE({
  owner,
  member,
  awarenessFrames,
}: {
  owner: Page;
  member: Page;
  awarenessFrames: CapturedAwareness[];
}) {
  const ownerPresence = owner.getByRole("list", { name: "閲覧中のメンバー" });
  const memberPresence = member.getByRole("list", { name: "閲覧中のメンバー" });
  await expect(ownerPresence).toBeVisible();
  await expect(memberPresence).toBeVisible();
  await expect(ownerPresence).toContainText("オーナー");
  await expect(ownerPresence).toContainText("メンバー花子");
  await expect(memberPresence).toContainText("オーナー");
  await expect(memberPresence).toContainText("メンバー花子");

  // Select "仕様" in owner's editor to broadcast cursor and selection range.
  await owner.locator(".bn-editor").click();
  await owner.keyboard.press("ControlOrMeta+End");
  await owner.keyboard.press("ArrowLeft");
  await owner.keyboard.press("ArrowLeft");
  await owner.keyboard.press("Shift+ArrowLeft");
  await owner.keyboard.press("Shift+ArrowLeft");

  const cursor = member.locator('.bn-editor [data-testid="collaboration-cursor"]');
  await expect(cursor).toBeAttached();
  await expect(cursor).toHaveAttribute("data-collaboration-user", "オーナー");
  await expect(cursor.locator(".bn-collaboration-cursor__label")).toBeVisible();
  await expect(cursor.locator(".bn-collaboration-cursor__label")).toHaveText("オーナー");
  await expect(member.locator(".bn-editor .ProseMirror-yjs-selection").first()).toBeVisible();

  await expect.poll(() => awarenessFrames.length).toBeGreaterThan(0);
  for (const frame of awarenessFrames) {
    const parsed = v.parse(awarenessFrameSchema, frame.data);
    expect(parsed.envelope.data.length).toBeGreaterThan(0);
    expect(frame.raw).not.toContain("オーナー");
    expect(frame.raw).not.toContain("メンバー花子");
    expect(frame.raw).not.toContain("anchor");
  }
}

async function insertTextAtEndInSuggestionMode(page: Page, text: string) {
  await page.locator(".bn-editor").click();
  await page.keyboard.press("ControlOrMeta+End");
  await page.keyboard.type(text);
}

async function verifyViewerSuggestionPermissions({ owner, member }: { owner: Page; member: Page }) {
  await owner.getByRole("button", { name: "提案モード", exact: true }).click();
  await expect(owner.getByTestId("suggestion-mode-badge")).toBeVisible();
  await insertTextAtEndInSuggestionMode(owner, "追加案A");
  await expect(owner.locator(".bn-editor .bn-suggestion-insert")).toContainText("追加案A");
  await owner.getByRole("button", { name: "提案モード", exact: true }).click();
  await runSyncStatusAction(owner);

  await expect(member.getByRole("button", { name: "提案モード", exact: true })).toHaveCount(0);
  await expect(member.locator(".bn-editor .bn-suggestion-insert")).toContainText("追加案A");

  await member.getByRole("button", { name: /^変更提案/ }).click();
  const dialog = member.getByRole("dialog", { name: "変更提案" });
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText("追加案A");
  await expect(dialog.getByRole("button", { name: "承認", exact: true })).toHaveCount(0);
  await expect(dialog.getByRole("button", { name: "却下", exact: true })).toHaveCount(0);
  await expect(dialog.getByRole("button", { name: "すべて承認", exact: true })).toHaveCount(0);
  await expect(dialog.getByRole("button", { name: "すべて却下", exact: true })).toHaveCount(0);
  await dialog.getByRole("button", { name: "閉じる", exact: true }).click();
}

async function promoteMemberToEditor({ owner, member }: { owner: Page; member: Page }) {
  await openWorkspaceSettings(owner);
  await owner.getByRole("combobox", { name: /メンバー花子 の権限$/ }).selectOption("editor");
  await expect(owner.getByText("メンバーの権限を変更しました", { exact: true })).toBeVisible();
  await owner.getByRole("button", { name: "閉じる", exact: true }).click();
  await runSyncStatusAction(member);
  await expect(member.locator(".bn-editor")).toHaveAttribute("contenteditable", "true");
  await expect(member.getByRole("button", { name: "提案モード", exact: true })).toBeVisible();
}

async function verifyEditorSuggestionsAndReview({ owner, member }: { owner: Page; member: Page }) {
  await member.getByRole("button", { name: "提案モード", exact: true }).click();
  await expect(member.getByTestId("suggestion-mode-badge")).toBeVisible();
  await insertTextAtEndInSuggestionMode(member, "更新案B");
  await expect(member.locator(".bn-editor .bn-suggestion-insert").last()).toContainText("更新案B");
  await member.getByRole("button", { name: "提案モード", exact: true }).click();
  await runSyncStatusAction(member);

  await expect(owner.getByRole("button", { name: "変更提案（2件）" })).toBeVisible();
  await owner.getByRole("button", { name: "変更提案（2件）" }).click();
  const dialog = owner.getByRole("dialog", { name: "変更提案" });
  const entries = dialog.getByTestId("suggestion-entry");
  await expect(entries).toHaveCount(2);

  // Reject the first entry individually, then accept the remaining entry in batch.
  await entries.first().getByRole("button", { name: "却下", exact: true }).click();
  await expect(entries).toHaveCount(1);
  await dialog.getByRole("button", { name: "すべて承認", exact: true }).click();
  await expect(entries).toHaveCount(0);
  await expect(dialog.getByText("変更提案はまだありません")).toBeVisible();
  await dialog.getByRole("button", { name: "閉じる", exact: true }).click();
  await runSyncStatusAction(owner);

  await expect(
    owner.locator(".bn-editor .bn-suggestion-insert, .bn-editor .bn-suggestion-delete"),
  ).toHaveCount(0);
  await expect(
    member.locator(".bn-editor .bn-suggestion-insert, .bn-editor .bn-suggestion-delete"),
  ).toHaveCount(0);

  const ownerText = (await owner.locator(".bn-editor").innerText()).trim();
  await expect
    .poll(async () => (await member.locator(".bn-editor").innerText()).trim())
    .toBe(ownerText);
}

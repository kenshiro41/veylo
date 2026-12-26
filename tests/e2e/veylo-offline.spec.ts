import { test, expect } from "@playwright/test";
import * as v from "valibot";
import { deviceSchema } from "../../packages/shared/src/index";
import {
  addBlankPage,
  savePageTitleAndBody,
  seedPageConflict,
  waitForSavedRevision,
} from "../fixtures/browser/ui-regression.fixture";
import {
  registerFixtureHooks,
  createVault,
  chooseLocalVault,
  api,
  human,
  newClientContext,
  passkey,
  register,
  unlockPasskey,
  unlockWithRecovery,
  runSyncStatusAction,
} from "../fixtures/browser/veylo.fixture";
registerFixtureHooks();
test("メモ編集・階層・検索・暗号化保存・オフライン解除・履歴", async ({ page, context }) => {
  // A fresh account registry probes the cloud session during initialization.
  // Start the local-only request assertion after that probe, not after rendering setup.
  const sessionProbe = page.waitForResponse(
    (response) => new URL(response.url()).pathname === "/api/me",
  );
  await page.goto("/");
  await sessionProbe;
  await passkey(page, true);
  await expect(page.getByRole("button", { name: "新しく始める", exact: true })).toBeVisible();
  const apiRequests: string[] = [];
  await page.route("**/api/**", async (route) => {
    apiRequests.push(route.request().url());
    await route.continue();
  });
  await chooseLocalVault(page);
  const recovery = await page.getByTestId("recovery-key").innerText();
  await page.getByRole("button", { name: "保管したのでパスキーを設定", exact: true }).click();
  await expect(page.getByLabel("ページタイトル")).toHaveValue("使い方");
  await expect(page.locator(".bn-editor")).toBeVisible();
  await page.getByLabel("ページタイトル").fill("秘密のプロジェクト");
  await page.getByRole("button", { name: /^タグ / }).click();
  await page.getByRole("combobox", { name: "タグを検索", exact: true }).fill("仕事, 個人");
  await page.getByRole("option", { name: "「仕事, 個人」を追加", exact: true }).click();
  await page.getByLabel("ページタイトル").click();
  await page.locator(".bn-editor").press("ControlOrMeta+End");
  await page.locator(".bn-editor").press("Enter");
  await page.keyboard.type("offline private memo");
  // The dev server has no production precache. Load this UI while online;
  // pwa.spec.ts separately covers the first-ever history load after going offline.
  await page.getByRole("button", { name: "変更履歴", exact: true }).click();
  await expect(page.getByTestId("history-list")).toBeVisible();
  await page
    .getByRole("dialog", { name: "変更履歴" })
    .getByRole("button", { name: "閉じる", exact: true })
    .click();
  await page.getByRole("button", { name: "ロック", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "保管庫のロックを解除", exact: true }),
  ).toBeVisible();
  await expect(page.getByText("offline private memo", { exact: true })).toHaveCount(0);
  await context.setOffline(true);
  await unlockPasskey(page);
  await expect(page.getByLabel("ページタイトル")).toHaveValue("秘密のプロジェクト");
  await expect(page.locator(".bn-editor")).toContainText("offline private memo");
  expect(apiRequests).toEqual([]);
  await page.getByRole("button", { name: "ページを追加", exact: true }).click();
  await page.getByLabel("ページタイトル").fill("子ページ");
  await page.getByRole("button", { name: /^親ページ / }).click();
  await page.getByPlaceholder("親ページを検索", { exact: true }).fill("プロジェクト");
  await page.getByRole("option", { name: "秘密のプロジェクト", exact: true }).click();
  await page.getByRole("button", { name: "検索", exact: true }).click();
  await page.getByLabel("ページを検索", { exact: true }).fill("子ページ");
  await expect(page.getByRole("navigation", { name: "ページ一覧" })).toContainText("子ページ");
  await expect(page.getByRole("navigation", { name: "ページ一覧" })).not.toContainText(
    "秘密のプロジェクト",
  );
  await page.getByLabel("ページを検索", { exact: true }).fill("");
  await page.getByRole("button", { name: "変更履歴", exact: true }).click();
  await expect(page.getByTestId("history-list")).toContainText("子ページ");
  await page
    .getByRole("button", { name: /子ページ.*内容を確認/ })
    .first()
    .click();
  await expect(page.getByRole("region", { name: "本文" })).toBeVisible();
  expect(apiRequests).toEqual([]);
  const persisted = await page.evaluate(
    async () =>
      new Promise<string>((resolve, reject) => {
        const rawRegistry = localStorage.getItem("veylo-accounts-v1");
        const parsed: unknown = rawRegistry ? JSON.parse(rawRegistry) : null;
        const activeId =
          parsed &&
          typeof parsed === "object" &&
          "activeAccountId" in parsed &&
          typeof parsed.activeAccountId === "string"
            ? parsed.activeAccountId
            : null;
        if (!activeId) {
          reject(new Error("Missing active account ID"));
          return;
        }
        const open = indexedDB.open(`veylo-account-${activeId}`);
        open.addEventListener("error", () => reject(open.error));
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
  expect(persisted).not.toContain(recovery);
  await context.setOffline(false);
});
test("狭幅でオフラインのIME確定後にレンダラーが停止しても保存済み本文を一度だけ復元する", async ({
  page,
  context,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const recovery = await createVault(page);
  const editor = page.getByLabel("ページ本文");
  await editor.press("ControlOrMeta+End");
  await editor.press("Enter");
  // Only the editor renderer goes offline. The recovery target must stay online
  // without broadcasting network commands to a crashed renderer.
  const reopened = await context.newPage();
  await reopened.setViewportSize({ width: 390, height: 844 });
  const cdp = await context.newCDPSession(page);
  await cdp.send("Network.enable");
  await cdp.send("Network.emulateNetworkConditions", {
    offline: true,
    latency: 0,
    downloadThroughput: -1,
    uploadThroughput: -1,
  });
  await expect.poll(() => page.evaluate(() => navigator.onLine)).toBe(false);
  await expect.poll(() => reopened.evaluate(() => navigator.onLine)).toBe(true);
  await page.bringToFront();
  await cdp.send("Input.imeSetComposition", {
    text: "かくてい",
    selectionStart: 4,
    selectionEnd: 4,
  });
  await cdp.send("Input.insertText", { text: "確定した入力" });
  await expect(editor).toContainText("確定した入力");
  await expect(page.getByTestId("sync-status-button")).toHaveAccessibleName(
    "同期ステータス（オフライン）",
  );
  // IME may commit inside an existing paragraph. Check the complete saved
  // body and count occurrences rather than assuming a separate text node.
  const committedBody = await editor.innerText();
  expect(committedBody.split("確定した入力")).toHaveLength(2);
  expect(committedBody).not.toContain("かくてい");
  const crashed = page.waitForEvent("crash");
  cdp.send("Page.crash").catch(() => {});
  await crashed;
  await page.close();
  await reopened.goto("/");
  await unlockWithRecovery(reopened, recovery);
  const restoredEditor = reopened.getByLabel("ページ本文");
  await expect(restoredEditor).toHaveText(committedBody, { useInnerText: true });
  expect((await restoredEditor.innerText()).split("確定した入力")).toHaveLength(2);
  await expect(restoredEditor).not.toContainText("かくてい");
  await reopened.getByRole("button", { name: "変更履歴", exact: true }).click();
  const historyDialog = reopened.getByRole("dialog", { name: "変更履歴", exact: true });
  await expect(historyDialog).toBeVisible();
  await expect(historyDialog.getByText("履歴を読み込んでいます…")).toBeHidden();
  const revisionButtons = historyDialog.getByRole("button", { name: /内容を確認/ });
  await expect(revisionButtons.first()).toBeVisible();
  const count = await revisionButtons.count();
  expect(count).toBeGreaterThan(0);
  for (let index = 0; index < count; index++) {
    await revisionButtons.nth(index).click();
    await expect(historyDialog.getByRole("region", { name: "本文" })).not.toContainText("かくてい");
  }
});

test("メモ専用保管庫の暗号化バックアップと復元", async ({ page, browser }) => {
  const recovery = await createVault(page);
  await expect(page.getByRole("navigation", { name: "保管庫" })).not.toContainText("パスワード");
  await page.getByLabel("ページタイトル").fill("Private note");
  await page.getByRole("button", { name: "設定とセキュリティ", exact: true }).click();
  await expect(
    page.getByText(/^このアカウントの端末内の暗号文 約 .* MiB · 書き出し上限 64 MiB$/),
  ).toBeVisible();
  await page.getByLabel("復旧キーで確認", { exact: true }).fill(recovery);
  const downloading = page.waitForEvent("download");
  await page.getByRole("button", { name: "バックアップを書き出す", exact: true }).click();
  const download = await downloading;
  const path = await download.path();
  expect(path).toBeTruthy();
  const clean = await newClientContext(browser);
  const restored = await clean.newPage();
  await restored.goto("/");
  await restored.getByText("別の方法を使用", { exact: true }).click();
  await restored.getByRole("button", { name: "暗号化バックアップから復元", exact: true }).click();
  await restored.getByLabel("バックアップファイル").setInputFiles(path);
  await restored.getByRole("dialog").getByLabel("復旧キー", { exact: true }).fill(recovery);
  await restored.getByRole("button", { name: "検証して復元", exact: true }).click();
  await expect(restored.getByLabel("ページタイトル")).toHaveValue("Private note");
  await expect(restored.getByRole("dialog")).not.toBeVisible();
  await expect(restored.getByRole("navigation", { name: "保管庫" })).not.toContainText(
    "パスワード",
  );
  await clean.close();
});
test("同期有効化後はオフラインでもPRFパスキーで保管庫を解除できる", async ({ page, context }) => {
  const recovery = await createVault(page);
  await human(page);
  await passkey(page, true);
  await register(page, recovery);
  await page.getByLabel("ページタイトル").fill("Offline Synced Passkey Note");
  await runSyncStatusAction(page);
  await expect(page.locator('[data-testid="sync-status-button"]')).toHaveAccessibleName("同期済み");
  await page.getByRole("button", { name: "ロック", exact: true }).click();
  await context.setOffline(true);
  await expect(page.getByText(/オフラインで開きます/)).toBeVisible();
  await page.getByRole("button", { name: "パスキーで開く", exact: true }).click();
  await expect(page.getByLabel("ページタイトル")).toHaveValue("Offline Synced Passkey Note");
  await context.setOffline(false);
});
test("セッション失効・ログアウト後も同じパスキーで再ログインし、最後の承認済み端末を保護する", async ({
  page,
}) => {
  const recovery = await createVault(page);
  await passkey(page);
  await register(page, recovery);
  await page.getByLabel("ページタイトル").fill("再ログイン後も残るメモ");
  await runSyncStatusAction(page);
  await expect(page.locator('[data-testid="sync-status-button"]')).toHaveAccessibleName("同期済み");
  const devices = v.parse(v.array(deviceSchema), (await api(page, "/devices")).body);
  expect(await api(page, `/devices/${devices[0].id}/revoke`, {})).toEqual({
    status: 409,
    body: { error: "LAST_APPROVED_DEVICE" },
  });
  const settings = async () => {
    await page.getByRole("button", { name: "設定とセキュリティ", exact: true }).click();
    await page.getByRole("tab", { name: "アカウントと端末", exact: true }).click();
  }; // End the server session while the open app still believes it is connected.
  expect((await api(page, "/logout", {})).status).toBe(200);
  await runSyncStatusAction(page);
  await expect(page.getByRole("alert")).toContainText("パスキーでログイン");
  await settings();
  for (let attempt = 0; attempt < 2; attempt++) {
    await page.getByRole("button", { name: "クラウド同期に再接続", exact: true }).click();
    await expect(page.getByText("有効なセッション 1件", { exact: true })).toBeVisible();
    expect((await api(page, "/me")).body).toMatchObject({
      approved: true,
      deviceId: devices[0].id,
    });
    if (attempt === 0) {
      await expect(
        page.getByTestId("device-row").getByRole("button", { name: "失効" }),
      ).toBeDisabled();
      await page.getByText("全端末のセッション", { exact: true }).click();
    }
    await page
      .getByRole("button", {
        name: attempt === 0 ? "全端末の同期を停止" : "クラウド同期を停止",
        exact: true,
      })
      .click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(page.getByLabel("ページタイトル")).toHaveValue("再ログイン後も残るメモ");
    await settings();
  }
  await page.getByRole("button", { name: "閉じる", exact: true }).click();
  await page.getByRole("button", { name: "ロック", exact: true }).click();
  await page.getByRole("button", { name: "パスキーで開く", exact: true }).click();
  await expect(page.getByLabel("ページタイトル")).toHaveValue("再ログイン後も残るメモ");
});

test("変更履歴の内容を確認してから選択版を復元でき、確認だけでは保存内容を変えない", async ({
  page,
}) => {
  await createVault(page);
  const created = await addBlankPage(page);
  await page.getByRole("button", { name: /^タグ / }).click();
  await page.getByRole("combobox", { name: "タグを検索", exact: true }).fill("版1タグ");
  await page.getByRole("option", { name: "「版1タグ」を追加", exact: true }).click();
  await page.getByLabel("ページタイトル").click();
  const revAfterTag = await waitForSavedRevision(page, created.pageId, created.revisionId);
  const rev1 = await savePageTitleAndBody(page, created.pageId, revAfterTag, {
    title: "版1のタイトル",
    body: "版1の本文",
  });
  await savePageTitleAndBody(page, created.pageId, rev1, {
    title: "版2のタイトル",
    body: "版2の本文",
    clearFirst: true,
  });

  await page.getByRole("button", { name: "変更履歴", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "変更履歴", exact: true });
  await expect(dialog).toBeVisible();
  await dialog
    .getByRole("button", { name: /版1のタイトル.*内容を確認/ })
    .first()
    .click();
  const body = dialog.getByRole("region", { name: "本文" });
  await expect(body).toContainText("版1の本文");
  await expect(dialog.getByRole("list", { name: "タグ" })).toContainText("版1タグ");
  await expect(page.getByLabel("ページタイトル")).toHaveValue("版2のタイトル");

  await dialog.getByRole("button", { name: "この版を復元", exact: true }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByLabel("ページタイトル")).toHaveValue("版1のタイトル");
  await expect(page.locator(".bn-editor")).toContainText("版1の本文");
  await expect(page.locator(".bn-editor")).not.toContainText("版2の本文");

  await page.getByRole("button", { name: "ロック", exact: true }).click();
  await unlockPasskey(page);
  await expect(page.getByLabel("ページタイトル")).toHaveValue("版1のタイトル");
  await expect(page.locator(".bn-editor")).toContainText("版1の本文");
});

test("競合の両版を比較してから選択でき、両方を残すと双方の本文が保持される", async ({ page }) => {
  await createVault(page);
  await seedPageConflict(page, {
    remoteTitle: "別端末のタイトル",
    remoteBody: "別端末の本文",
    localTitle: "この端末のタイトル",
    localBody: "この端末の本文",
  });

  const conflictChip = page.getByRole("button", { name: "1件の競合", exact: true });
  await expect(conflictChip).toBeVisible();
  await conflictChip.click();

  const dialog = page.getByRole("dialog", { name: "編集内容を確認", exact: true });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByText(/違いがある項目：.*タイトル.*本文/)).toBeVisible();
  await expect(dialog.getByRole("region", { name: "この端末" })).toContainText(
    "この端末のタイトル",
  );
  await expect(dialog.getByRole("region", { name: "この端末" })).toContainText("この端末の本文");
  await expect(dialog.getByRole("region", { name: "別の端末" })).toContainText("別端末のタイトル");
  await expect(dialog.getByRole("region", { name: "別の端末" })).toContainText("別端末の本文");

  await dialog.getByRole("button", { name: "両方を残す", exact: true }).click();
  await expect(dialog).toBeHidden();
  await expect(conflictChip).toHaveCount(0);

  const nav = page.getByRole("navigation", { name: "ページ一覧" });
  await expect(nav).toContainText("別端末のタイトル");
  await expect(nav).toContainText("この端末のタイトル（競合コピー）");

  await page.getByRole("button", { name: "ロック", exact: true }).click();
  await unlockPasskey(page);
  await expect(nav).toContainText("別端末のタイトル");
  await expect(nav).toContainText("この端末のタイトル（競合コピー）");
});

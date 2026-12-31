import { expect, type Page } from "@playwright/test";
import * as v from "valibot";
import { unlockPasskey, waitForEditor } from "./veylo.fixture";

const accountItemsSchema = v.object({
  activeId: v.string(),
  items: v.array(v.object({ id: v.string(), item: v.object({ revisionId: v.string() }) })),
});

export async function openSettings(page: Page) {
  const menu = page.getByRole("button", { name: "メニュー", exact: true });
  if (await menu.isVisible()) await menu.click();
  await page.getByRole("button", { name: "設定とセキュリティ", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "設定とセキュリティ" });
  await expect(dialog).toBeVisible();
  return dialog;
}

export async function prepareSavedSample(page: Page, mobile: boolean) {
  const menu = page.getByRole("button", { name: "メニュー", exact: true });
  if (mobile) {
    const closeMenu = page.getByRole("button", { name: "メニューを閉じる", exact: true });
    if (await closeMenu.isVisible()) await closeMenu.click();
    await expect(menu).toHaveAttribute("aria-expanded", "false");
    await expect(page.getByRole("main")).toBeVisible();
  }
  const title = page.getByLabel("ページタイトル");
  const sample = "デザイン検証用メモ";
  const status = page.getByRole("main").getByRole("button", {
    name: mobile
      ? /^同期ステータス（(?:この端末に保存|[1-9]\d*件の未同期)）$/u
      : /^(?:この端末に保存|[1-9]\d*件の未同期)$/u,
  });
  await waitForEditor(page);
  await expect(status).toBeVisible();
  await title.fill(sample);
  await title.blur();
  await expect(title).toHaveValue(sample);
  await expect(page.getByTestId("breadcrumbs").getByText(sample, { exact: true })).toBeVisible();
  await expect(status).toBeVisible();
  await expect(page.getByRole("alert")).toHaveCount(0);
  await expect(title).toBeEditable();
  await title.click({ trial: true });
  if (mobile) await expect(menu).toHaveAttribute("aria-expanded", "false");
}

async function readAccountItems(page: Page) {
  const raw = await page.evaluate(async () => {
    const rawRegistry = localStorage.getItem("veylo-accounts-v1");
    const parsed: unknown = rawRegistry ? JSON.parse(rawRegistry) : null;
    const activeId =
      parsed &&
      typeof parsed === "object" &&
      "activeAccountId" in parsed &&
      typeof parsed.activeAccountId === "string"
        ? parsed.activeAccountId
        : null;
    if (!activeId) throw new Error("Missing active account ID");
    return new Promise<string>((resolve, reject) => {
      const open = indexedDB.open(`veylo-account-${activeId}`);
      open.addEventListener("error", () => reject(open.error));
      open.onsuccess = () => {
        const tx = open.result.transaction(["items"]);
        const req = tx.objectStore("items").getAll();
        tx.oncomplete = () => {
          open.result.close();
          const items: unknown = req.result;
          resolve(JSON.stringify({ activeId, items }));
        };
        tx.addEventListener("error", () => {
          open.result.close();
          reject(tx.error);
        });
      };
    });
  });
  const data = v.parse(accountItemsSchema, JSON.parse(raw));
  return {
    activeId: data.activeId,
    items: data.items.map((row) => ({ id: row.id, revisionId: row.item.revisionId })),
  };
}

export async function waitForSavedRevision(page: Page, pageId: string, previousRevId: string) {
  let latest = "";
  await expect
    .poll(async () => {
      const snapshot = await readAccountItems(page);
      latest = snapshot.items.find((entry) => entry.id === pageId)?.revisionId ?? "";
      return latest && latest !== previousRevId;
    })
    .toBe(true);
  return latest;
}

export async function savePageTitleAndBody(
  page: Page,
  pageId: string,
  previousRevId: string,
  { title, body, clearFirst }: { title: string; body: string; clearFirst?: boolean },
) {
  const titleInput = page.getByLabel("ページタイトル");
  await titleInput.fill(title);
  const revAfterTitle = await waitForSavedRevision(page, pageId, previousRevId);
  const editor = await waitForEditor(page);
  await editor.click();
  if (clearFirst) {
    await page.keyboard.press("ControlOrMeta+A");
    await page.keyboard.press("Backspace");
  }
  await page.keyboard.insertText(body);
  await expect(editor).toContainText(body);
  await page.evaluate(() => window.dispatchEvent(new Event("veylo:flush")));
  return waitForSavedRevision(page, pageId, revAfterTitle);
}

export async function addBlankPage(page: Page) {
  const before = await readAccountItems(page);
  const menu = page.getByRole("button", { name: "メニュー", exact: true });
  if (await menu.isVisible()) await menu.click();
  await page.getByRole("button", { name: "ページを追加", exact: true }).click();
  const closeMenu = page.getByRole("button", { name: "メニューを閉じる", exact: true });
  if (await closeMenu.isVisible()) await closeMenu.click();
  await expect(page.getByLabel("ページタイトル")).toHaveValue("無題のページ");
  let created: { id: string; revisionId: string } | undefined;
  await expect
    .poll(async () => {
      const after = await readAccountItems(page);
      created = after.items.find(
        (entry) => !before.items.some((existing) => existing.id === entry.id),
      );
      return Boolean(created);
    })
    .toBe(true);
  if (!created) throw new Error("Failed to locate newly created page");
  return { activeId: before.activeId, pageId: created.id, revisionId: created.revisionId };
}

export async function seedPageConflict(
  page: Page,
  {
    localTitle,
    localBody,
    remoteTitle,
    remoteBody,
  }: { localTitle: string; localBody: string; remoteTitle: string; remoteBody: string },
) {
  const created = await addBlankPage(page);
  const remoteRevisionId = await savePageTitleAndBody(page, created.pageId, created.revisionId, {
    title: remoteTitle,
    body: remoteBody,
  });
  await savePageTitleAndBody(page, created.pageId, remoteRevisionId, {
    title: localTitle,
    body: localBody,
    clearFirst: true,
  });
  await page.evaluate(
    async ({ activeId, pageId, remoteRevisionId: remoteRevId }) =>
      new Promise<void>((resolve, reject) => {
        const open = indexedDB.open(`veylo-account-${activeId}`);
        open.addEventListener("error", () => reject(open.error));
        open.onsuccess = () => {
          const tx = open.result.transaction(["items", "revisions", "conflicts"], "readwrite");
          const itemReq = tx.objectStore("items").get(pageId);
          const remoteReq = tx.objectStore("revisions").get(remoteRevId);
          let localItem: unknown = null;
          let remoteItem: unknown = null;
          let completed = 0;
          const maybePutConflict = () => {
            completed += 1;
            if (completed < 2) return;
            if (!localItem || !remoteItem) {
              tx.abort();
              reject(new Error("Missing local or remote revision for conflict seed"));
              return;
            }
            tx.objectStore("conflicts").put({
              id: pageId,
              local: localItem,
              remote: remoteItem,
              version: 2,
            });
          };
          itemReq.onsuccess = () => {
            const row: unknown = itemReq.result;
            localItem = typeof row === "object" && row !== null && "item" in row ? row.item : null;
            maybePutConflict();
          };
          remoteReq.onsuccess = () => {
            const row: unknown = remoteReq.result;
            remoteItem = typeof row === "object" && row !== null && "item" in row ? row.item : null;
            maybePutConflict();
          };
          tx.oncomplete = () => {
            open.result.close();
            resolve();
          };
          tx.addEventListener("error", () => {
            open.result.close();
            reject(tx.error);
          });
        };
      }),
    { activeId: created.activeId, pageId: created.pageId, remoteRevisionId },
  );
  await page.reload();
  await unlockPasskey(page);
  await waitForEditor(page);
}

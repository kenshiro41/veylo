import type { Page, Browser, CDPSession, BrowserContext } from "@playwright/test";
import { test, expect } from "@playwright/test";
import { unlock, encryptAttachment, decryptAttachment } from "../../packages/crypto/src/index";
import {
  keyResponseSchema,
  recordSchema,
  pullSchema,
  deviceSchema,
  keyBundleSchema,
  attachmentSchema,
  pageSocketMessageSchema,
} from "../../packages/shared/src/index";
import { requireValue } from "../fixtures/required";
import { registerFixtureHooks, createVault, api, passkey, register } from "./veylo.fixture";
registerFixtureHooks();
async function copyPasskey(
  source: { cdp: CDPSession; authenticatorId: string },
  destination: { cdp: CDPSession; authenticatorId: string },
) {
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
async function approveReplacementViaCode(page: Page, newPage: Page, replacementId: string) {
  const replacementCode = await newPage.getByLabel("確認コード").inputValue();
  await page.getByRole("button", { name: "設定とセキュリティ", exact: true }).click();
  await page.getByRole("button", { name: "アカウントと端末", exact: true }).click();
  await page.getByLabel("新しい端末の確認コード").fill(replacementCode);
  await page
    .locator(".device-row")
    .filter({ hasText: replacementId.slice(0, 8) })
    .getByRole("button", { name: "承認", exact: true })
    .click();
  await expect(page.getByText("端末を更新しました", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "閉じる", exact: true }).click();
}
test("Passkey・端末承認・D1同期・冪等性・認可・失効", async ({ page, browser }) => {
  const { recovery, auth, mutation, keyResponse, bundle, asset } = await publishEncryptedPage(page);
  const { second, newPage, pending, otherAuth, approvePayload } = await approveSecondDevice(
    browser,
    auth,
    page,
  );
  await mergeAndReorderOnBothDevices(page, newPage, second);
  await copyPasskey(otherAuth, auth);
  expect((await api(page, `/devices/${pending.id}/revoke`, {})).status).toBe(200);
  expect(await api(newPage, "/sync?cursor=0")).toMatchObject({
    status: 401,
    body: { error: "DEVICE_REVOKED" },
  });
  await expect(
    newPage.getByRole("heading", { name: "保管庫にログイン", exact: true }),
  ).toBeVisible();
  await expect(newPage.locator(".bn-editor")).toHaveCount(0);
  await expect(
    newPage.getByText("この端末は失効されたため保管庫をロックしました", { exact: false }),
  ).toBeVisible();
  await copyPasskey(auth, otherAuth);
  await newPage.getByRole("button", { name: "パスキーでログイン", exact: true }).click();
  await expect(
    newPage.getByRole("heading", { name: "この端末を承認する", exact: true }),
  ).toBeVisible();
  const updatedDevices = deviceSchema.array().parse((await api(page, "/devices")).body);
  expect(updatedDevices.find((d) => d.id === pending.id)?.status).toBe("revoked");
  const replacement = requireValue(updatedDevices.find((d) => d.status === "pending"));
  expect(replacement.id).not.toBe(pending.id);
  expect((await api(newPage, "/keys")).status).toBe(403);
  await copyPasskey(otherAuth, auth);
  await approveReplacementViaCode(page, newPage, replacement.id);
  await copyPasskey(auth, otherAuth);
  await expect(newPage.locator(".bn-editor")).toBeVisible();
  await newPage.getByRole("button", { name: "設定とセキュリティ", exact: true }).click();
  await newPage.getByRole("button", { name: "アカウントと端末", exact: true }).click();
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
  const anonRecovery = await createVault(anon);
  await passkey(anon);
  await register(anon, anonRecovery);
  expect((await api(anon, "/sync", mutation)).status).toBe(404);
  expect((await api(anon, `/files/${asset.id}`)).status).toBe(404);
  expect((await api(anon, `/devices/${pending.id}/approve`, approvePayload)).status).toBe(404);
  expect((await api(page, "/keys", { bundle, baseVersion: keyResponse.version })).status).toBe(200);
  expect((await api(page, "/keys", { bundle, baseVersion: keyResponse.version })).status).toBe(409);
  await expect(
    unlock(
      keyBundleSchema.parse(recordSchema.parse((await api(page, "/keys")).body).bundle),
      recovery,
      true,
    ),
  ).resolves.toBeInstanceOf(Map);
  await second.close();
  await anonymous.close();
});
test("WSのACKを失っても再接続後に同じ保存を一度だけ確定する", async ({ page }) => {
  let armed = false;
  let dropped: string | undefined;
  await page.routeWebSocket("**/api/sync/socket**", (route) => {
    const server = route.connectToServer();
    server.onMessage(async (message) => {
      const frame = pageSocketMessageSchema.parse(JSON.parse(message.toString()));
      if (armed && frame.type === "saved") {
        armed = false;
        dropped = frame.mutationId;
        await route.close({ code: 1012, reason: "Injected disconnect" });
        return;
      }
      route.send(message);
    });
  });
  await publishEncryptedPage(page);
  const previous = pullSchema.parse((await api(page, "/sync?cursor=0")).body).cursor;
  armed = true;
  await page.getByLabel("ページタイトル").fill("Saved after reconnect");
  await expect.poll(() => dropped).toBeDefined();
  await expect(page.locator(".sync-button")).toHaveText("同期済み");
  const next = pullSchema.parse((await api(page, `/sync?cursor=${previous}`)).body);
  expect(next.events.map((event) => event.mutationId)).toEqual([dropped]);
  expect(await page.getByLabel("ページタイトル").inputValue()).toBe("Saved after reconnect");
});

async function publishEncryptedPage(page: Page) {
  const recovery = await createVault(page);
  const auth = await passkey(page);
  const verification = await register(page, recovery);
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
  const event = requireValue(events.at(-1));
  expect(JSON.stringify(events)).not.toContain("Cross-device secret");
  const mutation = { id: event.mutationId, baseVersion: event.version - 1, item: event.item };
  const keyResponse = keyResponseSchema.parse((await api(page, "/keys")).body);
  const bundle = keyBundleSchema.parse(keyResponse.bundle);
  const keys = await unlock(bundle, recovery, true);
  const asset = await encryptAttachment(
    requireValue(keys.get(bundle.vaults[0].id)),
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
  return { recovery, auth, mutation, keyResponse, bundle, asset };
}

async function approveSecondDevice(
  browser: Browser,
  auth: { cdp: CDPSession; authenticatorId: string },
  page: Page,
) {
  const second = await browser.newContext();
  const newPage = await second.newPage();
  await newPage.goto("/");
  const otherAuth = await passkey(newPage); // The emulated security key moves between browsers; keep its signature counter in sync.
  await copyPasskey(auth, otherAuth);
  await newPage.getByRole("button", { name: "既存アカウントでログイン", exact: true }).click();
  await expect(
    newPage.getByRole("heading", { name: "この端末を承認する", exact: true }),
  ).toBeVisible();
  await newPage.getByText("承認リンク・IDで承認する", { exact: true }).click();
  await expect(
    newPage.getByRole("button", { name: "承認リンクをコピー", exact: true }),
  ).toBeVisible();
  expect((await api(newPage, "/keys")).status).toBe(403);
  expect((await api(newPage, "/sync?cursor=0")).status).toBe(403);
  const list = deviceSchema.array().parse((await api(page, "/devices")).body);
  const pending = requireValue(list.find((d) => d.status === "pending"));
  expect(pending).toBeTruthy();
  await expect(newPage.getByLabel("この端末の承認ID")).toHaveValue(pending.id);
  const pageSockets: string[] = [];
  newPage.on("websocket", (socket) => pageSockets.push(new URL(socket.url()).pathname));
  await copyPasskey(otherAuth, auth);
  const approvePayload = await approveFromLink(page, newPage, pending.id);
  expect((await api(newPage, `/devices/${pending.id}/approve`, approvePayload)).status).toBe(409);
  await copyPasskey(auth, otherAuth);
  expect((await api(page, `/devices/${pending.id}/approve`, {})).status).toBe(400);
  expect((await api(page, `/devices/${pending.id}/approve`, approvePayload)).status).toBe(409);
  await expect(newPage.getByLabel("ページタイトル")).toHaveValue("Cross-device secret");
  await expect(newPage.locator(".bn-editor")).toBeVisible();
  await expect.poll(() => pageSockets.includes("/api/sync/socket")).toBe(true);
  return { second, newPage, pending, otherAuth, approvePayload };
}

async function approveFromLink(page: Page, pendingPage: Page, deviceId: string) {
  const origin = new URL(pendingPage.url()).origin;
  await pendingPage.context().grantPermissions(["clipboard-read", "clipboard-write"], { origin });
  await pendingPage.getByRole("button", { name: "承認リンクをコピー", exact: true }).click();
  await expect(pendingPage.getByText("承認リンクをコピーしました", { exact: true })).toBeVisible();
  const link = await pendingPage.evaluate(() => navigator.clipboard.readText());
  expect(link).toMatch(new RegExp(`^${origin}/#approve-device=${deviceId}\\.[A-Za-z0-9_-]{43}$`));
  await page.goto(link);
  await expect(page).toHaveURL(`${origin}/`);
  await expect(page.getByText("保管庫を開くと承認する端末を確認できます。")).toBeVisible();
  await page.getByRole("button", { name: "パスキーで解除", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "新しい端末の承認" });
  await expect(dialog.getByLabel("承認対象の端末ID")).toHaveValue(deviceId);
  await expect(dialog.getByLabel("確認コード")).toHaveValue(
    /^[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/,
  );
  expect((await api(pendingPage, "/keys")).status).toBe(403);
  const verification = page.waitForResponse((response) =>
    response.url().endsWith("/api/auth/reauth/verify"),
  );
  const approvalReq = page.waitForRequest(
    (req) => req.url().endsWith(`/api/devices/${deviceId}/approve`) && req.method() === "POST",
  );
  await dialog.getByRole("button", { name: "この端末を承認", exact: true }).click();
  expect((await verification).ok()).toBe(true);
  const approvePayload: unknown = (await approvalReq).postDataJSON();
  await expect(dialog.getByText("端末を承認しました", { exact: true })).toBeVisible();
  await dialog.getByRole("button", { name: "閉じる", exact: true }).click();
  return approvePayload;
}

async function mergeAndReorderOnBothDevices(page: Page, newPage: Page, second: BrowserContext) {
  await Promise.all([
    addParagraph(page, "Live from the first"),
    addParagraph(newPage, "Live from the second"),
  ]);
  await expect(page.locator(".bn-editor")).toContainText("Live from the second");
  await expect(newPage.locator(".bn-editor")).toContainText("Live from the first");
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
  const converged = pullSchema.parse((await api(page, "/sync?cursor=0")).body).cursor; // Wait past the save debounce to detect remote updates being sent back as local edits.
  await page.waitForTimeout(1200);
  expect(pullSchema.parse((await api(page, "/sync?cursor=0")).body).cursor).toBe(converged);
  await newPage.getByRole("button", { name: "ページを追加", exact: true }).click();
  await newPage.getByLabel("ページタイトル").fill("Another page");
  await editsOnDifferentPages(page, newPage);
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
}
async function editsOnDifferentPages(first: Page, second: Page) {
  const original = await first.getByLabel("ページタイトル").inputValue();
  await expect(pageLink(first, "Another page")).toBeVisible();
  const requests: string[] = [];
  for (const device of [first, second])
    device.on("request", (request) => {
      if (new URL(request.url()).pathname === "/api/sync") requests.push(request.method());
    });
  await Promise.all([
    addParagraph(first, "First page only"),
    addParagraph(second, "Second page only"),
  ]);
  await pageLink(first, "Another page").click();
  await pageLink(second, original).click();
  await expect(first.locator(".bn-editor")).toContainText("Second page only");
  await expect(second.locator(".bn-editor")).toContainText("First page only");
  expect(requests).toEqual([]);
  await pageLink(second, "Another page").click();
}
function pageLink(device: Page, title: string) {
  return device.locator(".page-tree .page-link").filter({ hasText: title });
}
async function addParagraph(device: Page, text: string) {
  const editor = device.locator(".bn-editor");
  await editor.press("Control+End");
  await editor.press("Enter");
  await device.keyboard.type(text);
}

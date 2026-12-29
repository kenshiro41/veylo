import type { Page, Browser, CDPSession, BrowserContext } from "@playwright/test";
import { test, expect } from "@playwright/test";
import * as v from "valibot";
import {
  unlock,
  decryptItem,
  encryptAttachment,
  decryptAttachment,
} from "../../packages/crypto/src/index";
import {
  type SyncEvent,
  mutationSchema,
  keyResponseSchema,
  recordSchema,
  pullSchema,
  deviceSchema,
  keyBundleSchema,
  attachmentSchema,
  pageSocketMessageSchema,
} from "../../packages/shared/src/index";
import {
  api,
  apiHeaders,
  approveDeviceFromLink,
  confirmDeviceApproval,
  copyDeviceApprovalLink,
  createVault,
  human,
  newClientContext,
  openDeviceApprovalLink,
  passkey,
  register,
  registerFixtureHooks,
  runSyncStatusAction,
} from "../fixtures/browser/veylo.fixture";
import { requireValue } from "../fixtures/required";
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
  for (const credential of credentials) {
    await destination.cdp.send("WebAuthn.addCredential", {
      authenticatorId: destination.authenticatorId,
      credential,
    });
  }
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
  await newPage.getByRole("button", { name: "パスキーで開く", exact: true }).click();
  await expect(
    newPage.getByRole("heading", { name: "この端末を承認する", exact: true }),
  ).toBeVisible();
  const updatedDevices = v.parse(v.array(deviceSchema), (await api(page, "/devices")).body);
  expect(updatedDevices.find((d) => d.id === pending.id)?.status).toBe("revoked");
  const replacement = requireValue(updatedDevices.find((d) => d.status === "pending"));
  expect(replacement.id).not.toBe(pending.id);
  expect((await api(newPage, "/keys")).status).toBe(403);
  await copyPasskey(otherAuth, auth);
  const replacementConfirmation = await approveDeviceFromLink(
    page,
    await copyDeviceApprovalLink(newPage),
  );
  await copyPasskey(auth, otherAuth);
  await confirmDeviceApproval(newPage, replacementConfirmation);
  await expect(newPage.locator(".bn-editor")).toBeVisible();
  await newPage.getByRole("button", { name: "設定とセキュリティ", exact: true }).click();
  await newPage.getByRole("tab", { name: "アカウントと端末", exact: true }).click();
  await expect(newPage.getByText("有効なセッション 2件", { exact: true })).toBeVisible();
  await newPage.getByRole("button", { name: "閉じる", exact: true }).click();
  const anonymous = await newClientContext(browser);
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
    headers: apiHeaders({
      Origin: "https://evil.example",
      "Content-Type": "application/json",
      "X-Veylo-Request": "1",
    }),
    data: {},
  });
  expect(csrf.status()).toBe(403);
  await human(anon);
  await passkey(anon);
  await anon.getByRole("button", { name: "新しく始める", exact: true }).click();
  await anon.getByRole("button", { name: "複数の端末で使う", exact: true }).click();
  await anon.getByRole("button", { name: "保管したのでパスキーを設定", exact: true }).click();
  await expect(anon.getByLabel("ページタイトル")).toHaveValue("使い方");
  expect((await api(anon, "/sync", mutation)).status).toBe(404);
  expect((await api(anon, `/files/${asset.id}`)).status).toBe(404);
  expect((await api(anon, `/devices/${pending.id}/approve`, approvePayload)).status).toBe(404);
  expect((await api(page, "/keys", { bundle, baseVersion: keyResponse.version })).status).toBe(200);
  expect((await api(page, "/keys", { bundle, baseVersion: keyResponse.version })).status).toBe(409);
  await expect(
    unlock(
      v.parse(keyBundleSchema, v.parse(recordSchema, (await api(page, "/keys")).body).bundle),
      recovery,
    ),
  ).resolves.toBeInstanceOf(Map);
  await newPage.getByRole("button", { name: "設定とセキュリティ", exact: true }).click();
  await newPage.getByRole("tab", { name: "アカウントと端末", exact: true }).click();
  await newPage.getByText("全端末のセッション", { exact: true }).click();
  await newPage.getByRole("button", { name: "終了", exact: true }).click();
  await expect(newPage.getByText("有効なセッション 1件", { exact: true })).toBeVisible();
  expect((await api(page, "/keys")).status).toBe(401);
  expect((await api(newPage, "/keys")).status).toBe(200);
  await expect(page.locator(".bn-editor")).toBeVisible();
  await second.close();
  await anonymous.close();
});
test("WSのACKを失っても再接続後に同じ保存を一度だけ確定する", async ({ page }) => {
  let armed = false;
  let dropped: string | undefined;
  await page.routeWebSocket("**/api/sync/socket**", (route) => {
    const server = route.connectToServer();
    server.onMessage(async (message) => {
      const frame = v.parse(pageSocketMessageSchema, JSON.parse(message.toString()));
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
  const previous = v.parse(pullSchema, (await api(page, "/sync?cursor=0")).body).cursor;
  armed = true;
  await page.getByLabel("ページタイトル").fill("Saved after reconnect");
  await expect.poll(() => dropped).toBeDefined();
  await expect(page.locator('[data-testid="sync-status-button"]')).toHaveAccessibleName("同期済み");
  const next = v.parse(pullSchema, (await api(page, `/sync?cursor=${previous}`)).body);
  expect(next.events.map((event) => event.mutationId)).toEqual([dropped]);
  expect(await page.getByLabel("ページタイトル").inputValue()).toBe("Saved after reconnect");
});

test("承認直後の初回送信中に相手の本文を受信しても両端末と確定版に追記が残る", async ({
  page,
  browser,
}) => {
  const { auth, mutation, bundle, recovery } = await publishEncryptedPage(page);
  const { item } = mutation;
  const key = requireValue((await unlock(bundle, recovery)).get(item.vaultId));
  const race = firstSaveRace(item.id);
  const { second, newPage } = await approveSecondDevice(browser, auth, page, race.install);
  try {
    await addParagraph(newPage, "Second contribution");
    await expect.poll(race.pending).toBe(true);
    await addParagraph(page, "First contribution");
    await expect.poll(race.receivedBody).toBe(true);
    race.release();
    await expect.poll(race.conflict).toBe(409);
    for (const device of [page, newPage]) {
      const editor = device.locator(".bn-editor");
      await expect(editor).toContainText("First contribution");
      await expect(editor).toContainText("Second contribution");
      await expect(device.getByTestId("sync-status-button")).toHaveAccessibleName("同期済み");
    }
    const { events } = v.parse(pullSchema, (await api(page, "/sync?cursor=0")).body);
    const latest = requireValue(events.findLast((event) => event.item.id === item.id));
    const body = v.parse(recordSchema, await decryptItem(key, latest.item));
    expect(JSON.stringify(body.blocks)).toContain("First contribution");
    expect(JSON.stringify(body.blocks)).toContain("Second contribution");
    for (const device of [page, newPage]) {
      await expect
        .poll(() => localConfirmation(device, bundle.id, latest))
        .toMatchObject({
          current: { item: latest.item, version: latest.version },
          confirmed: { item: latest.item, version: latest.version },
          queued: 0,
          conflicts: 0,
        });
    }
  } finally {
    race.release();
    await second.close();
  }
});

function firstSaveRace(pageId: string) {
  // Hold only the first push. The selected page must still receive body updates before its 409.
  const gate = Promise.withResolvers<void>();
  let pending: string | undefined;
  let receivedBody = false;
  let conflict: number | undefined;
  const install = (device: Page) =>
    device.routeWebSocket("**/api/sync/socket**", (route) => {
      const server = route.connectToServer();
      route.onMessage(async (message) => {
        if (!pending && message !== "ping") {
          const frame = v.parse(recordSchema, JSON.parse(message.toString()));
          const push = v.safeParse(mutationSchema, frame.mutation ?? frame);
          if (push.success && push.output.item.id === pageId) {
            pending = push.output.id;
            await gate.promise;
          }
        }
        server.send(message);
      });
      server.onMessage((message) => {
        const frame = v.parse(pageSocketMessageSchema, JSON.parse(message.toString()));
        if (
          pending &&
          frame.type === "update" &&
          "item" in frame.event &&
          frame.event.item.id === pageId
        ) {
          receivedBody = true;
        }
        if (pending && frame.type === "error" && frame.mutationId === pending) {
          conflict = frame.status;
        }
        route.send(message);
      });
    });
  return {
    install,
    release: gate.resolve,
    pending: () => !!pending,
    receivedBody: () => receivedBody,
    conflict: () => conflict,
  };
}

async function localConfirmation(device: Page, accountId: string, latest: SyncEvent) {
  return device.evaluate(
    ({ account, id, revision }) =>
      new Promise((resolve, reject) => {
        const open = indexedDB.open(`veylo-account-${account}`);
        open.addEventListener("error", () => reject(open.error));
        open.onsuccess = () => {
          const tx = open.result.transaction(["items", "revisions", "queue", "conflicts"]);
          open.result.close();
          const row = tx.objectStore("items").get(id);
          const history = tx.objectStore("revisions").get(revision);
          const queued = tx.objectStore("queue").index("item.id").count(id);
          const conflicts = tx.objectStore("conflicts").count(id);
          tx.addEventListener("abort", () => reject(tx.error));
          tx.oncomplete = () =>
            resolve({
              current: row.result as unknown,
              confirmed: history.result as unknown,
              queued: queued.result,
              conflicts: conflicts.result,
            });
        };
      }),
    {
      account: accountId,
      id: latest.item.id,
      revision: latest.item.revisionId,
    },
  );
}

async function publishEncryptedPage(page: Page) {
  const recovery = await createVault(page);
  await human(page);
  const auth = await passkey(page);
  const verification = await register(page, recovery);
  expect(
    (await api(page, "/auth/register/verify", verification.request().postDataJSON())).status,
  ).toBe(400);
  await page.getByLabel("ページタイトル").fill("Cross-device secret");
  await runSyncStatusAction(page);
  await expect(page.locator('[data-testid="sync-status-button"]')).toHaveAccessibleName("同期済み");
  await expect
    .poll(
      async () => v.parse(pullSchema, (await api(page, "/sync?cursor=0")).body).events.at(-1)?.item,
    )
    .toBeTruthy();
  const events = v.parse(pullSchema, (await api(page, "/sync?cursor=0")).body).events;
  const event = requireValue(events.at(-1));
  expect(JSON.stringify(events)).not.toContain("Cross-device secret");
  const mutation = { id: event.mutationId, baseVersion: event.version - 1, item: event.item };
  const keyResponse = v.parse(keyResponseSchema, (await api(page, "/keys")).body);
  const bundle = v.parse(keyBundleSchema, keyResponse.bundle);
  const keys = await unlock(bundle, recovery);
  const asset = await encryptAttachment(
    requireValue(keys.get(bundle.vaults[0].id)),
    bundle.vaults[0].id,
    1,
    new TextEncoder().encode("private attachment"),
  );
  expect((await api(page, `/files/${asset.id}`, asset, "PUT")).status).toBe(200);
  const downloaded = v.parse(attachmentSchema, (await api(page, `/files/${asset.id}`)).body);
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
  const afterReplay = v.parse(pullSchema, (await api(page, "/sync?cursor=0")).body).events;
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
  beforeOpen?: (device: Page) => Promise<void>,
) {
  const second = await newClientContext(browser);
  const newPage = await second.newPage();
  await beforeOpen?.(newPage);
  await newPage.goto("/");
  await human(newPage);
  const otherAuth = await passkey(newPage); // The emulated security key moves between browsers; keep its signature counter in sync.
  await copyPasskey(auth, otherAuth);
  await newPage.getByRole("button", { name: "パスキーで開く", exact: true }).click();
  await expect(
    newPage.getByRole("heading", { name: "この端末を承認する", exact: true }),
  ).toBeVisible();
  const link = await copyDeviceApprovalLink(newPage);
  expect((await api(newPage, "/keys")).status).toBe(403);
  expect((await api(newPage, "/sync?cursor=0")).status).toBe(403);
  const list = v.parse(v.array(deviceSchema), (await api(page, "/devices")).body);
  const pending = requireValue(list.find((d) => d.status === "pending"));
  const pageSockets: string[] = [];
  newPage.on("websocket", (socket) => pageSockets.push(new URL(socket.url()).pathname));
  await copyPasskey(otherAuth, auth);
  const { approvePayload, confirmation } = await approveFromLink(page, newPage, pending.id, link);
  expect((await api(newPage, `/devices/${pending.id}/approve`, approvePayload)).status).toBe(409);
  await copyPasskey(auth, otherAuth);
  expect((await api(page, `/devices/${pending.id}/approve`, {})).status).toBe(400);
  expect((await api(page, `/devices/${pending.id}/approve`, approvePayload)).status).toBe(409);
  await expect(newPage.getByRole("textbox", { name: "承認確認情報", exact: true })).toHaveValue("");
  await expect(newPage.getByLabel("ページタイトル")).toHaveCount(0);
  expect(pageSockets).not.toContain("/api/sync/socket");
  await confirmDeviceApproval(newPage, confirmation);
  await expect(newPage.getByLabel("ページタイトル")).toHaveValue("Cross-device secret");
  await expect(newPage.locator(".bn-editor")).toBeVisible();
  await expect.poll(() => pageSockets.includes("/api/sync/socket")).toBe(true);
  return { second, newPage, pending, otherAuth, approvePayload };
}

async function approveFromLink(page: Page, pendingPage: Page, deviceId: string, link: string) {
  const origin = new URL(pendingPage.url()).origin;
  expect(new URL(link).origin).toBe(origin);
  expect(new URL(link).hash).toMatch(
    new RegExp(
      `^#approve-device=[a-f0-9-]+\\.${deviceId}\\.[A-Za-z0-9_-]{43}\\.[A-Za-z0-9_-]{43}$`,
    ),
  );
  const dialog = await openDeviceApprovalLink(page, link, false);
  await expect(page).toHaveURL(`${origin}/`);
  await expect(page.getByText("保管庫を開くと承認する端末を確認できます。")).toBeVisible();
  await page.getByRole("button", { name: "パスキーで開く", exact: true }).click();
  await expect(
    dialog.getByText("新しい端末から直接受け取ったリンクであることを確認してください。"),
  ).toBeVisible();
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
  const confirmation = await dialog
    .getByRole("textbox", { name: "承認確認情報", exact: true })
    .inputValue();
  await dialog.getByRole("button", { name: "閉じる", exact: true }).click();
  return { approvePayload, confirmation };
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
  await runSyncStatusAction(page);
  await expect(page.locator('[data-testid="sync-status-button"]')).toHaveAccessibleName("同期済み");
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
  for (const device of [page, newPage]) {
    await expect(device.locator('[data-testid="sync-status-button"]')).toHaveAccessibleName(
      "同期済み",
    );
  }
  const converged = v.parse(pullSchema, (await api(page, "/sync?cursor=0")).body).cursor; // Wait past the save debounce to detect remote updates being sent back as local edits.
  await page.waitForTimeout(1200);
  expect(v.parse(pullSchema, (await api(page, "/sync?cursor=0")).body).cursor).toBe(converged);
  await newPage.getByRole("button", { name: "ページを追加", exact: true }).click();
  await newPage.getByLabel("ページタイトル").fill("Another page");
  await editsOnDifferentPages(page, newPage);
  const secondTitles = newPage.locator('[data-testid="page-link-title"]');
  const beforeMove = await secondTitles.allTextContents();
  await newPage
    .locator('[data-testid="page-link"]')
    .first()
    .dragTo(newPage.locator('[data-testid="page-link"]').nth(1), {
      targetPosition: { x: 60, y: 25 },
    });
  await expect(secondTitles).toHaveText(beforeMove.toReversed());
  await runSyncStatusAction(newPage);
  await expect(newPage.locator('[data-testid="sync-status-button"]')).toHaveAccessibleName(
    "同期済み",
  );
  await runSyncStatusAction(page);
  await expect(page.locator('[data-testid="page-link-title"]')).toHaveText(beforeMove.toReversed());
}
async function editsOnDifferentPages(first: Page, second: Page) {
  const original = await first.getByLabel("ページタイトル").inputValue();
  await expect(pageLink(first, "Another page")).toBeVisible();
  const requests: string[] = [];
  for (const device of [first, second]) {
    device.on("request", (request) => {
      if (new URL(request.url()).pathname === "/api/sync") requests.push(request.method());
    });
  }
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
  return device.locator('[data-testid="page-link"]').filter({ hasText: title });
}
async function addParagraph(device: Page, text: string) {
  const editor = device.locator(".bn-editor");
  await editor.press("Control+End");
  await editor.press("Enter");
  await device.keyboard.type(text);
}

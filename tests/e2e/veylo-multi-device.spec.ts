import { type Browser, type CDPSession, expect, type Page, test } from "@playwright/test";
import * as v from "valibot";
import { generateDeviceKeyPair } from "../../packages/crypto/src/device-keys";
import {
  deviceGrantClaimResponseSchema,
  deviceSchema,
  formatVerificationCode,
  keyResponseSchema,
  sessionSchema,
  workspaceSchema,
} from "../../packages/shared/src/index";
import {
  api,
  approveDeviceFromLink,
  confirmDeviceApproval,
  copyDeviceApprovalLink,
  copyOobApprovalLink,
  createVault,
  newClientContext,
  openDeviceApprovalLink,
  openManualApproval,
  human,
  passkey,
  registerFixtureHooks,
  runSyncStatusAction,
  unlockWithRecovery,
} from "../fixtures/browser/veylo.fixture";
import { requireValue } from "../fixtures/required";

registerFixtureHooks();

type AuthHandle = { cdp: CDPSession; authenticatorId: string };

async function createSyncedAccount(page: Page, hasPrf = true) {
  await page.goto("/");
  await human(page);
  const auth = await passkey(page, hasPrf);
  await page.getByRole("button", { name: "新しく始める", exact: true }).click();
  await page.getByRole("button", { name: "複数の端末で使う", exact: true }).click();
  const recovery = await page.getByTestId("recovery-key").innerText();
  await page.getByRole("button", { name: "保管したのでパスキーを設定", exact: true }).click();
  await expect(page.getByLabel("ページタイトル")).toHaveValue("使い方");
  return { auth, recovery };
}

async function copyCredentials(source: AuthHandle, destination: AuthHandle) {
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

async function openNewDeviceContext(
  browser: Browser,
  sourceAuth: AuthHandle,
  hasPrf: boolean,
  clientIp = `device-${crypto.randomUUID()}`,
) {
  const ctx = await newClientContext(browser, undefined, clientIp);
  const page = await ctx.newPage();
  await page.goto("/");
  await human(page);
  const auth = await passkey(page, hasPrf);
  await copyCredentials(sourceAuth, auth);
  await page.getByRole("button", { name: "パスキーで開く", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "この端末を承認する", exact: true }),
  ).toBeVisible();
  const session = v.parse(sessionSchema, (await api(page, "/me")).body);
  const code = formatVerificationCode(requireValue(session.keyFingerprint));
  expect(session.approved).toBe(false);
  expect((await api(page, "/keys")).status).toBe(403);
  expect((await api(page, "/sync?cursor=0")).status).toBe(403);
  return { ctx, page, auth, code, deviceId: session.deviceId };
}

async function openDeviceSettings(page: Page) {
  await page.getByRole("button", { name: "設定とセキュリティ", exact: true }).click();
  await page.getByRole("tab", { name: "アカウントと端末", exact: true }).click();
}

async function openPasskeyManager(page: Page) {
  const summary = page.getByText("パスキーを管理", { exact: true });
  const details = page.locator("details").filter({ has: summary });
  if ((await details.getAttribute("open")) === null) await summary.click();
}

async function ensurePasskeyListVisible(page: Page) {
  const button = page.getByRole("button", { name: "登録済みパスキーを表示", exact: true });
  if (await button.isVisible()) await button.click();
}

async function rejectPendingDevice(page: Page, deviceId: string) {
  await openDeviceSettings(page);
  await page
    .getByTestId("device-row")
    .filter({ hasText: deviceId.slice(0, 8) })
    .getByRole("button", { name: "拒否", exact: true })
    .click();
  await expect(page.getByText("端末の承認を拒否しました", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "閉じる", exact: true }).click();
}

async function approveDeviceRequest(page: Page, device: { page: Page }) {
  return approveDeviceFromLink(page, await copyDeviceApprovalLink(device.page));
}

async function addLocalPasskey(page: Page, auth: AuthHandle, name: string, hasPrf = false) {
  let saved = await auth.cdp.send("WebAuthn.getCredentials", {
    authenticatorId: auth.authenticatorId,
  });
  let currentAuth = auth;
  await page.route(
    "**/api/auth/passkeys/options",
    async (route) => {
      saved = await currentAuth.cdp.send("WebAuthn.getCredentials", {
        authenticatorId: currentAuth.authenticatorId,
      });
      await currentAuth.cdp.send("WebAuthn.removeVirtualAuthenticator", {
        authenticatorId: currentAuth.authenticatorId,
      });
      currentAuth = await passkey(page, hasPrf);
      await route.continue();
    },
    { times: 1 },
  );
  await openDeviceSettings(page);
  await openPasskeyManager(page);
  await page.getByText("パスキーに名前を付ける（任意）", { exact: true }).click();
  await page.getByLabel("パスキー名（任意）").fill(name);
  await page.getByRole("button", { name: "予備のパスキーを登録", exact: true }).click();
  await expect(page.getByText("予備のパスキーを登録しました", { exact: true })).toBeVisible();
  await ensurePasskeyListVisible(page);
  await expect(page.getByRole("listitem").filter({ hasText: name })).toBeVisible();
  await page.getByRole("button", { name: "閉じる", exact: true }).click();
  await currentAuth.cdp.send("WebAuthn.removeVirtualAuthenticator", {
    authenticatorId: currentAuth.authenticatorId,
  });
  const restored = await passkey(page, true);
  for (const credential of saved.credentials) {
    await restored.cdp.send("WebAuthn.addCredential", {
      authenticatorId: restored.authenticatorId,
      credential,
    });
  }
  return restored;
}

test("synced passkey multi-device login, rejection, mutual approval, per-device passkey and realtime sync", async ({
  page,
  browser,
}) => {
  const { auth: initialAuth } = await createSyncedAccount(page, true);
  const rejected = await openNewDeviceContext(browser, initialAuth, false);
  await copyCredentials(rejected.auth, initialAuth);
  const banner = page.getByRole("status").filter({ hasText: "新しい端末の承認リクエスト" });
  await banner.getByRole("button", { name: "後で対応" }).click();
  await expect(banner).toHaveCount(0);
  await page.getByLabel("ページタイトル").fill("既存暗号化メモ");
  await expect(page.locator('[data-testid="sync-status-button"]')).toHaveAccessibleName("同期済み");
  await expect(banner).toHaveCount(0);

  const device2 = await openNewDeviceContext(browser, initialAuth, false);
  await copyCredentials(device2.auth, initialAuth);
  await expect(banner.getByText("新しい端末の承認リクエスト", { exact: true })).toBeVisible();
  await banner.getByRole("button", { name: "後で対応" }).click();
  await rejectPendingDevice(page, rejected.deviceId);
  expect((await api(rejected.page, "/me")).status).toBe(401);
  await rejected.ctx.close();
  await expect(banner).toHaveCount(0);

  const confirmation = await approveDeviceRequest(page, device2);
  await copyCredentials(initialAuth, device2.auth);
  await confirmDeviceApproval(device2.page, confirmation);

  await expect(device2.page.getByLabel("ページタイトル")).toHaveValue("既存暗号化メモ");
  device2.auth = await addLocalPasskey(device2.page, device2.auth, "端末固有キー", false);

  await page.locator(".bn-editor").click();
  await page.keyboard.type("端末1リアルタイム ");
  await expect(device2.page.locator(".bn-editor")).toContainText("端末1リアルタイム");
  await device2.page.locator(".bn-editor").click();
  await device2.page.keyboard.type("端末2リアルタイム");
  await expect(page.locator(".bn-editor")).toContainText("端末2リアルタイム");

  expect(
    v
      .parse(v.array(deviceSchema), (await api(page, "/devices")).body)
      .some((d) => d.id === rejected.deviceId && d.status === "rejected"),
  ).toBe(true);
  await device2.ctx.close();
});

const trashTestLink = (client: Page) =>
  client.getByTestId("page-link-title").filter({ hasText: "復元する同期メモ" });
const removePage = async (client: Page) => {
  await client.getByRole("button", { name: "ゴミ箱へ移動", exact: true }).click();
  await client
    .getByRole("dialog", { name: "このページをゴミ箱へ移動しますか？" })
    .getByRole("button", { name: "ゴミ箱へ移動", exact: true })
    .click();
};

test("削除したページを別端末のゴミ箱から復元して再削除する", async ({ page, browser }) => {
  const { auth } = await createSyncedAccount(page);
  const device = await openNewDeviceContext(browser, auth, false);
  const peer = device.page;
  try {
    await copyCredentials(device.auth, auth);
    const confirmation = await approveDeviceRequest(page, device);
    await copyCredentials(auth, device.auth);
    await confirmDeviceApproval(peer, confirmation);
    await expect(peer.getByLabel("ページタイトル")).toHaveValue("使い方");
    await page.getByRole("button", { name: "ページを追加", exact: true }).click();
    await page.getByLabel("ページタイトル").fill("復元する同期メモ");
    await expect(trashTestLink(peer)).toBeVisible();
    await removePage(page);
    await expect(trashTestLink(peer)).toHaveCount(0);
    await peer.getByRole("button", { name: "ゴミ箱", exact: true }).click();
    const trash = peer.getByRole("dialog", { name: "ゴミ箱" });
    await trash
      .getByRole("listitem")
      .filter({ hasText: "復元する同期メモ" })
      .getByRole("button", { name: "復元" })
      .click();
    await trash.getByRole("button", { name: "復元する" }).click();
    await expect(trash.getByText("ゴミ箱は空です")).toBeVisible();
    await peer.keyboard.press("Escape");
    await expect(trashTestLink(page)).toBeVisible();
    await trashTestLink(peer).click();
    await expect(peer.getByLabel("ページタイトル")).toHaveValue("復元する同期メモ");
    await removePage(peer);
    await expect(trashTestLink(page)).toHaveCount(0);
  } finally {
    await device.ctx.close();
  }
});

test("independent passkey revocation, 2FA recovery on device loss, revoked reconnect and invite separation", async ({
  page,
  browser,
}) => {
  const { auth: initialAuth, recovery } = await createSyncedAccount(page, true);
  await page.getByLabel("ページタイトル").fill("全端末喪失テストメモ");
  await expect(page.locator('[data-testid="sync-status-button"]')).toHaveAccessibleName("同期済み");
  const auth1 = await addLocalPasskey(page, initialAuth, "予備キー", false);

  await openDeviceSettings(page);
  await openPasskeyManager(page);
  await ensurePasskeyListVisible(page);
  await page
    .getByRole("listitem")
    .filter({ hasText: "予備キー" })
    .getByRole("button", { name: "パスキーを失効", exact: true })
    .click();
  await expect(page.getByRole("listitem").filter({ hasText: "予備キー" })).toHaveCount(0);
  expect((await api(page, "/me")).status).toBe(200);
  await page.getByRole("button", { name: "閉じる", exact: true }).click();

  const device2 = await openNewDeviceContext(browser, auth1, true);
  await device2.page.getByText("承認済み端末が使えない場合", { exact: true }).click();
  await device2.page.getByLabel("復旧キー", { exact: true }).fill(recovery);
  await device2.page.getByRole("button", { name: "復旧キーでこの端末を承認", exact: true }).click();
  await expect(device2.page.getByLabel("ページタイトル")).toHaveValue("全端末喪失テストメモ");
  await expect(page.getByRole("heading", { name: "保管庫にログイン", exact: true })).toBeVisible();
  await expect(page.getByLabel("ページタイトル")).toHaveCount(0);
  await expect(
    page.getByText("この端末は失効されたため保管庫をロックしました", { exact: false }),
  ).toBeVisible();
  expect((await api(page, "/me")).status).toBe(401);

  await copyCredentials(device2.auth, auth1);
  await page.reload();
  await human(page);
  await page.getByRole("button", { name: "パスキーで開く", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "この端末を承認する", exact: true }),
  ).toBeVisible();
  await copyCredentials(auth1, device2.auth);

  await device2.page.getByRole("button", { name: /^ワークスペースを切り替え / }).click();
  await device2.page.getByRole("button", { name: "ワークスペースの設定", exact: true }).click();
  await device2.page.getByLabel("新しいワークスペース名").fill("チーム共有");
  await device2.page.getByRole("button", { name: "ワークスペースを作成", exact: true }).click();
  await expect(device2.page.locator('button[aria-label^="ワークスペースを切り替え"]')).toHaveText(
    "チーム共有",
  );
  await device2.page.getByRole("button", { name: "招待リンクを発行", exact: true }).click();
  const inviteUrl = await device2.page
    .getByRole("textbox", { name: "招待リンク", exact: true })
    .inputValue();
  await device2.page.getByRole("button", { name: "閉じる", exact: true }).click();

  await device2.page.goto(inviteUrl);
  await device2.page.getByRole("button", { name: "ワークスペースに参加", exact: true }).click();
  await expect(device2.page.getByRole("alert")).toContainText("所有するワークスペース");
  await device2.page
    .getByRole("dialog", { name: "ワークスペースへの招待" })
    .getByRole("button", { name: "閉じる", exact: true })
    .click();

  const userBCtx = await newClientContext(browser, undefined, `userb-${crypto.randomUUID()}`);
  const userB = await userBCtx.newPage();
  await createSyncedAccount(userB, true);
  await userBCtx.clearCookies({ name: "veylo_human" });
  const loginRequests: string[] = [];
  userB.on("request", (req) => {
    const pathname = new URL(req.url()).pathname;
    if (pathname.startsWith("/api/auth/login/")) loginRequests.push(pathname);
  });
  await userB.goto(inviteUrl);
  await expect(
    userB.getByRole("heading", { name: "保管庫のロックを解除", exact: true }),
  ).toBeVisible();
  await userB.getByRole("button", { name: "パスキーで開く", exact: true }).click();
  expect(loginRequests).toEqual([]);
  await userB.getByRole("button", { name: "ワークスペースに参加", exact: true }).click();
  await expect(userB.locator('button[aria-label^="ワークスペースを切り替え"]')).toHaveText(
    "チーム共有",
  );
  await userBCtx.close();
  await device2.ctx.close();
});

test("rejects approver-side key substitution and tampered DeviceKeyGrant claim end-to-end", async ({
  page,
  browser,
}) => {
  const { auth: initialAuth } = await createSyncedAccount(page, true);
  await page.getByLabel("ページタイトル").fill("鍵共有負例テスト");
  await expect(page.locator('[data-testid="sync-status-button"]')).toHaveAccessibleName("同期済み");

  const device2 = await openNewDeviceContext(browser, initialAuth, false);
  await copyCredentials(device2.auth, initialAuth);

  const decoy = await generateDeviceKeyPair(crypto.randomUUID());
  let approvePosts = 0;
  await page.route(`**/api/devices/${device2.deviceId}/approve`, (route) => {
    approvePosts++;
    return route.continue();
  });
  await page.route("**/api/devices", async (route) => {
    const response = await route.fetch();
    const list = v.parse(v.array(deviceSchema), await response.json());
    const tampered = list.map((d) =>
      d.id === device2.deviceId ? { ...d, encryptPublicKey: decoy.encryptPublicKey } : d,
    );
    await route.fulfill({ response, json: tampered });
  });

  const link = await copyDeviceApprovalLink(device2.page);
  const dialog = await openDeviceApprovalLink(page, link);
  await dialog.getByRole("button", { name: "この端末を承認", exact: true }).click();
  await expect(
    dialog
      .getByRole("alert")
      .filter({ hasText: /公開鍵と確認コードが一致しません/ })
      .first(),
  ).toBeVisible();
  expect(approvePosts).toBe(0);
  await dialog.getByRole("button", { name: "閉じる", exact: true }).click();

  let tamperClaim = true;
  let claimAttempts = 0;
  await device2.page.route("**/api/devices/grant/claim", async (route) => {
    claimAttempts++;
    const response = await route.fetch();
    if (!tamperClaim) {
      await route.fulfill({ response });
      return;
    }
    const payload = v.parse(deviceGrantClaimResponseSchema, await response.json());
    const tamperedPayload = {
      ...payload,
      grant: { ...payload.grant, signature: "A".repeat(payload.grant.signature.length) },
    };
    await route.fulfill({ response, json: tamperedPayload });
  });

  await page.unroute("**/api/devices");
  const confirmation = await approveDeviceRequest(page, device2);
  expect(approvePosts).toBe(1);
  await copyCredentials(initialAuth, device2.auth);

  await confirmDeviceApproval(device2.page, confirmation);
  await expect(device2.page.getByRole("alert")).toContainText(/一致しません|検証できません/);
  expect(claimAttempts).toBeGreaterThanOrEqual(1);
  await expect(device2.page.getByLabel("ページタイトル")).toHaveCount(0);
  await device2.page.getByRole("button", { name: "エラーを閉じる", exact: true }).click();

  tamperClaim = false;
  await confirmDeviceApproval(device2.page, confirmation);
  await expect(device2.page.getByLabel("ページタイトル")).toHaveValue("鍵共有負例テスト");
  await device2.ctx.close();
});

async function syncAndUnlockWithPasskey(page: Page, expectedTitle: string) {
  const unlockButton = page.getByRole("button", { name: "パスキーで開く", exact: true });
  const syncStatusButton = page.getByTestId("sync-status-button");
  const syncActionButton = page
    .getByRole("dialog", { name: "同期ステータス" })
    .getByRole("button", { name: /^(今すぐ同期|保存を再試行)$/ });

  // The peer may auto-lock from the WebSocket notification while we attempt to open the sync dialog.
  await expect(async () => {
    if (await unlockButton.isVisible()) return;
    if (await syncActionButton.isVisible()) {
      await syncActionButton.click({ timeout: 2_000 }).catch(() => undefined);
    } else if (await syncStatusButton.isVisible()) {
      await syncStatusButton.click({ timeout: 2_000 }).catch(() => undefined);
    }
    await expect(unlockButton).toBeVisible({ timeout: 2_000 });
  }).toPass({ timeout: 15_000 });

  await unlockButton.click();
  await expect(page.getByLabel("ページタイトル")).toHaveValue(expectedTitle);
}

async function addNativePrfPasskey(
  page: Page,
  auth: AuthHandle,
  name: string,
  syncFrom?: AuthHandle,
) {
  let nextAuth = auth;
  await page.route(
    "**/api/auth/passkeys/options",
    async (route) => {
      if (syncFrom) await copyCredentials(auth, syncFrom);
      await auth.cdp.send("WebAuthn.removeVirtualAuthenticator", {
        authenticatorId: auth.authenticatorId,
      });
      nextAuth = await passkey(page, true);
      await route.continue();
    },
    { times: 1 },
  );
  await openDeviceSettings(page);
  await openPasskeyManager(page);
  await page.getByText("パスキーに名前を付ける（任意）", { exact: true }).click();
  await page.getByLabel("パスキー名（任意）").fill(name);
  await page.getByRole("button", { name: "予備のパスキーを登録", exact: true }).click();
  await expect(page.getByText("予備のパスキーを登録しました", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "閉じる", exact: true }).click();
  return nextAuth;
}

async function openSecuritySettings(page: Page) {
  await page.getByRole("button", { name: "設定とセキュリティ", exact: true }).click();
  await page.getByRole("tab", { name: "セキュリティと復旧", exact: true }).click();
}

async function reissueRecoveryKey(
  page: Page,
  current: string,
  mode: "local" | "synced" | "lost-response",
) {
  await page.getByText("暗号鍵の更新", { exact: true }).click();
  const start = page.getByRole("button", { name: "復旧キーも再発行する", exact: true });
  if (test.info().config.configFile?.endsWith("playwright.functional-preview.config.ts")) {
    await expect(start).toHaveCount(0);
    return;
  }
  await page.getByLabel("復旧キー", { exact: true }).fill(current);
  await start.click();
  const key = await page.getByTestId("new-recovery-key").innerText();
  const submit = page.getByRole("button", { name: "復旧キーを再発行して鍵を更新" });
  await expect(submit).toBeDisabled();
  await page.getByLabel("保管した新しい復旧キー").fill(key);
  if (mode !== "local") {
    await expect(submit).toBeDisabled();
    await page.getByRole("button", { name: "配布先を確認", exact: true }).click();
    await expect(page.getByRole("listitem").filter({ hasText: "この端末" })).toBeVisible();
  }
  if (mode === "lost-response") {
    await page.route("**/api/keys", async (route) => {
      if (route.request().method() !== "POST") return route.continue();
      const response = await route.fetch();
      expect(response.ok()).toBe(true);
      await route.abort();
    });
    const lost = page.waitForEvent(
      "requestfailed",
      (request) => request.method() === "POST" && request.url().endsWith("/api/keys"),
    );
    await submit.click();
    await lost;
    await page.reload();
    await syncAndUnlockWithPasskey(page, "使い方");
  } else {
    await submit.click();
  }
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page.getByLabel("ページタイトル")).toHaveValue("使い方");
  return key;
}

async function createTeamAndReturnToPersonal(page: Page) {
  await page.getByRole("button", { name: /^ワークスペースを切り替え / }).click();
  await page.getByRole("button", { name: "ワークスペースの設定", exact: true }).click();
  await page.getByLabel("新しいワークスペース名").fill("鍵を更新するチーム");
  await page.getByRole("button", { name: "ワークスペースを作成", exact: true }).click();
  await expect(page.locator('button[aria-label^="ワークスペースを切り替え"]')).toHaveText(
    "鍵を更新するチーム",
  );
  await page.getByRole("button", { name: "閉じる", exact: true }).click();
  await page.getByRole("button", { name: /^ワークスペースを切り替え / }).click();
  await page.getByRole("option", { name: "マイワークスペース", exact: true }).click();
}

const selectWorkspaceSettings = async (target: Page, name: string) => {
  const picker = target.getByRole("button", { name: /^ワークスペースを切り替え / });
  await picker.click();
  await target.getByRole("option", { name, exact: true }).click();
  await expect(picker).toHaveText(name);
  await picker.click();
  await target.getByRole("button", { name: "ワークスペースの設定", exact: true }).click();
};
test("restores an enrolled workspace on a replacement owner device after loss of all grants", async ({
  page,
  browser,
}) => {
  test.skip(
    test.info().config.configFile?.endsWith("playwright.functional-preview.config.ts") === true,
    "Recovery management is disabled in production",
  );
  const { auth, recovery } = await createSyncedAccount(page);
  await createTeamAndReturnToPersonal(page);
  await selectWorkspaceSettings(page, "鍵を更新するチーム");
  await page.getByRole("button", { name: "メンバーを維持して鍵を更新" }).click();
  await page.getByRole("button", { name: "配布先を確認" }).click();
  await page.getByLabel(/^共有鍵の復旧キー/).fill(recovery);
  await page.getByRole("button", { name: "パスキーで確認して鍵を更新" }).click();
  await expect(page.getByText("共有鍵を更新しました", { exact: true })).toBeVisible();
  await page.getByText("共有鍵の復旧照合コード", { exact: true }).click();
  await page.getByRole("button", { name: "復旧照合コードを表示" }).click();
  const confirmed = await page.getByLabel("確定済みの復旧照合コード").inputValue();
  await page.getByRole("button", { name: "閉じる", exact: true }).click();
  await page.getByRole("button", { name: "ページを追加", exact: true }).click();
  await page.getByLabel("ページタイトル").fill("端末喪失前のメモ");
  await page.locator(".bn-editor").click();
  await page.keyboard.type("Recovered workspace text");
  await expect(page.getByTestId("sync-status-button")).toHaveAccessibleName("同期済み");
  const peer = await openNewDeviceContext(browser, auth, false);
  try {
    const target = peer.page;
    await target.getByText("承認済み端末が使えない場合", { exact: true }).click();
    await target.getByLabel("復旧キー", { exact: true }).fill(recovery);
    await target.getByRole("button", { name: "復旧キーでこの端末を承認", exact: true }).click();
    await expect(target.getByLabel("ページタイトル")).toHaveValue("使い方");
    await selectWorkspaceSettings(target, "鍵の更新待ちワークスペース");
    await target.getByText("所有者の全端末を失った場合", { exact: true }).click();
    const submit = target.getByRole("button", { name: "パスキーで確認して共有停止・復旧" });
    const code = target.getByLabel("共有鍵の復旧照合コード", { exact: true });
    const secret = target.getByLabel("所有者の復旧キー");
    await code.fill("A".repeat(43));
    await secret.fill(recovery);
    await submit.click();
    await expect(target.getByText("共有鍵の復旧照合コードが一致しません")).toBeVisible();
    await expect(secret).toHaveValue("");
    await code.fill(confirmed);
    await secret.fill(recovery);
    await target.route(
      "**/api/workspaces/*/rotate",
      async (route) => {
        const response = await route.fetch();
        expect(response.ok()).toBe(true);
        await route.abort();
      },
      { times: 1 },
    );
    await submit.click();
    await expect(target.getByText("共有を停止し、この端末で共有鍵を復旧しました")).toBeVisible();
    await expect(target.getByRole("button", { name: /^ワークスペースを切り替え / })).toHaveText(
      "鍵を更新するチーム",
    );
    await target.getByRole("button", { name: "閉じる", exact: true }).click();
    await expect(target.getByLabel("ページタイトル")).toHaveValue("端末喪失前のメモ");
    await expect(target.locator(".bn-editor")).toContainText("Recovered workspace text");
  } finally {
    await peer.ctx.close();
  }
});

test("recovery key reissue keeps the owned workspace pending until verified redistribution", async ({
  page,
}) => {
  test.skip(
    test.info().config.configFile?.endsWith("playwright.functional-preview.config.ts") === true,
    "Recovery management is disabled in production",
  );
  const { recovery } = await createSyncedAccount(page);
  await createTeamAndReturnToPersonal(page);
  await openSecuritySettings(page);
  const progress = page.getByText(/^侵害後の復旧/);
  await progress.click();
  await page.getByRole("button", { name: "侵害の疑いを記録" }).click();
  await expect(page.getByText(/復旧キーを再発行してください/)).toBeVisible();
  const nextRecovery = requireValue(await reissueRecoveryKey(page, recovery, "synced"));
  await page.reload();
  await syncAndUnlockWithPasskey(page, "使い方");
  await openSecuritySettings(page);
  await progress.click();
  await expect(page.getByText(/個人鍵を更新・配布済み/)).toBeVisible();
  await expect(page.getByText(/鍵を更新するチーム（1 \/ 2）配布先を確認/)).toBeVisible();
  const close = page.getByRole("button", { name: "閉じる", exact: true });
  await close.click();
  const picker = page.getByRole("button", { name: /^ワークスペースを切り替え / });
  await picker.click();
  await page.getByRole("option", { name: "鍵を更新するチーム", exact: true }).click();
  await expect(picker).toHaveText("鍵を更新するチーム");
  await picker.click();
  await page.getByRole("button", { name: "ワークスペースの設定", exact: true }).click();
  await page.getByRole("button", { name: "メンバーを維持して鍵を更新" }).click();
  await page.getByRole("button", { name: "配布先を確認" }).click();
  const field = page.getByLabel(/^共有鍵の復旧キー/);
  await field.fill(nextRecovery);
  await page.getByRole("button", { name: "パスキーで確認して鍵を更新" }).click();
  await expect(page.getByText("共有鍵を更新しました", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "メンバーを維持して鍵を更新" }).click();
  await expect(field).toHaveValue("");
  const rotate = page.getByRole("button", { name: "パスキーで確認して鍵を更新" });
  await rotate.click();
  await expect(
    page.getByText("登録済みの共有鍵を更新するには復旧キーを入力してください"),
  ).toBeVisible();
  await field.fill(nextRecovery);
  await rotate.click();
  await expect(field).toHaveCount(0);
  await close.click();
  await openSecuritySettings(page);
  await progress.click();
  await expect(page.getByText("鍵を更新するチーム（3 / 2）更新・配布済み")).toBeVisible();
  await page.getByRole("button", { name: "新たな侵害を記録" }).click();
  await expect(page.getByText(/復旧キーを再発行してください.*2 \/ 必要な世代 3/)).toBeVisible();
  await expect(page.getByText(/鍵を更新するチーム（3 \/ 4）配布先を確認/)).toBeVisible();
  await close.click();
  await picker.click();
  await page.getByRole("option", { name: "マイワークスペース", exact: true }).click();
  await openSecuritySettings(page);
  const reissued = requireValue(await reissueRecoveryKey(page, nextRecovery, "synced"));
  await picker.click();
  await page.getByRole("option", { name: "鍵を更新するチーム", exact: true }).click();
  await expect(picker).toHaveText("鍵を更新するチーム");
  await picker.click();
  await page.getByRole("button", { name: "ワークスペースの設定", exact: true }).click();
  await page.getByRole("button", { name: "メンバーを維持して鍵を更新" }).click();
  await field.fill(reissued);
  await rotate.click();
  await expect(page.getByText("共有鍵を更新しました", { exact: true })).toBeVisible();
});

test("local recovery key reissue revokes the previous key and preserves pages offline", async ({
  page,
}) => {
  const current = await createVault(page);
  await openSecuritySettings(page);
  const key = await reissueRecoveryKey(page, current, "local");
  if (!key) return;
  await page.context().setOffline(true);
  await page.getByRole("button", { name: "ロック", exact: true }).click();
  await unlockWithRecovery(page, current);
  await expect(page.getByRole("alert")).toBeVisible();
  await expect(page.getByLabel("ページタイトル")).toHaveCount(0);
  await page.getByRole("button", { name: "エラーを閉じる", exact: true }).click();
  await page.getByLabel("復旧キー", { exact: true }).fill(key);
  await page.getByRole("button", { name: "保管庫を解除", exact: true }).click();
  await expect(page.getByLabel("ページタイトル")).toHaveValue("使い方");
});

test("synced recovery key reissue reconciles a lost response and authenticates a new device", async ({
  page,
  browser,
}) => {
  const { auth, recovery } = await createSyncedAccount(page);
  await openSecuritySettings(page);
  const progress = page.getByText(/^侵害後の復旧/);
  if (test.info().config.configFile?.endsWith("playwright.functional-preview.config.ts")) {
    await expect(progress).toHaveCount(0);
    await reissueRecoveryKey(page, recovery, "synced");
    return;
  }
  await progress.click();
  await page.getByRole("button", { name: "侵害の疑いを記録" }).click();
  await expect(page.getByText(/復旧キーを再発行してください/)).toBeVisible();
  const key = requireValue(await reissueRecoveryKey(page, recovery, "lost-response"));
  await expect(page.getByTestId("sync-status-button")).toHaveAccessibleName("同期済み");
  await openSecuritySettings(page);
  await progress.click();
  await expect(page.getByText(/個人鍵を更新・配布済み/)).toBeVisible();
  await page.getByRole("button", { name: "閉じる", exact: true }).click();
  const peer = await openNewDeviceContext(browser, auth, false);
  try {
    await peer.page.getByText("承認済み端末が使えない場合", { exact: true }).click();
    const secret = peer.page.getByLabel("復旧キー", { exact: true });
    const submit = peer.page.getByRole("button", { name: "復旧キーでこの端末を承認", exact: true });
    await secret.fill(recovery);
    await submit.click();
    await expect(peer.page.getByRole("alert")).toContainText("復旧キーが正しくありません");
    await peer.page.getByRole("button", { name: "エラーを閉じる", exact: true }).click();
    expect((await api(peer.page, "/keys")).status).toBe(403);
    await secret.fill(key);
    await submit.click();
    await expect(peer.page.getByLabel("ページタイトル")).toHaveValue("使い方");
    await openSecuritySettings(peer.page);
    await peer.page.getByText(/^侵害後の復旧/).click();
    await expect(peer.page.getByText(/個人鍵を更新・配布済み/)).toBeVisible();
  } finally {
    await peer.ctx.close();
  }
});

async function approvedPeerWithPrf(
  page: Page,
  browser: Browser,
  initialAuth: AuthHandle,
  title: string,
) {
  const device2 = await openNewDeviceContext(browser, initialAuth, false);
  await copyCredentials(device2.auth, initialAuth);
  const confirmation = await approveDeviceRequest(page, device2);
  await copyCredentials(initialAuth, device2.auth);
  await confirmDeviceApproval(device2.page, confirmation);
  await expect(device2.page.getByLabel("ページタイトル")).toHaveValue(title);

  // Give both devices independent native PRF passkeys (CDP addCredential does not carry PRF secrets).
  device2.auth = await addNativePrfPasskey(
    device2.page,
    device2.auth,
    "端末2 PRFキー",
    initialAuth,
  );
  return device2;
}

test("recovery key reissue preserves offline edits on another approved device", async ({
  page,
  browser,
}) => {
  test.skip(
    test.info().config.configFile?.endsWith("playwright.functional-preview.config.ts") === true,
    "Recovery management is disabled in production",
  );
  const { auth, recovery } = await createSyncedAccount(page);
  const peer = await approvedPeerWithPrf(page, browser, auth, "使い方");
  try {
    await syncAndUnlockWithPasskey(page, "使い方");
    await peer.ctx.setOffline(true);
    const status = peer.page.getByTestId("sync-status-button");
    await expect(status).toHaveAccessibleName("オフライン");
    await peer.page.locator(".bn-editor").click();
    await peer.page.keyboard.type("offline before recovery");
    await expect(status).toHaveAccessibleName("オフライン");
    await peer.page.getByRole("button", { name: "ロック", exact: true }).click();
    await expect(page.locator(".bn-editor")).not.toContainText("offline before recovery");
    await openSecuritySettings(page);
    const next = requireValue(await reissueRecoveryKey(page, recovery, "synced"));
    await expect(page.getByTestId("sync-status-button")).toHaveAccessibleName("同期済み");
    await openSecuritySettings(page);
    requireValue(await reissueRecoveryKey(page, next, "synced"));
    await page.locator(".bn-editor").click();
    await page.keyboard.type("online after recovery");
    await expect(page.getByTestId("sync-status-button")).toHaveAccessibleName("同期済み");
    // Model a return after two missed generations, with no surviving session or in-memory edits.
    await peer.ctx.clearCookies({ name: "veylo_session" });
    await peer.ctx.setOffline(false);
    await peer.page.reload();
    await human(peer.page);
    expect((await api(peer.page, "/me")).status).toBe(401);
    await syncAndUnlockWithPasskey(peer.page, "使い方");
    await expect(peer.page.locator(".bn-editor")).toContainText("online after recovery");
    await expect(peer.page.locator(".bn-editor")).toContainText("offline before recovery");
    await expect(status).toHaveAccessibleName("同期済み");
    await expect(page.locator(".bn-editor")).toContainText("offline before recovery");
    await expect(page.locator(".bn-editor")).toContainText("online after recovery");
  } finally {
    await peer.ctx.close();
  }
});

test("multi-device synced VAK+VMK rotation unlocks peer via DeviceKeyGrant fallback and keeps sync active", async ({
  page,
  browser,
}) => {
  const { auth: initialAuth, recovery } = await createSyncedAccount(page, true);
  await page.getByLabel("ページタイトル").fill("ローテーション前メモ");
  await expect(page.locator('[data-testid="sync-status-button"]')).toHaveAccessibleName("同期済み");

  const device2 = await approvedPeerWithPrf(page, browser, initialAuth, "ローテーション前メモ");
  await syncAndUnlockWithPasskey(page, "ローテーション前メモ");
  await expect(page.locator('[data-testid="sync-status-button"]')).toHaveAccessibleName("同期済み");
  await addNativePrfPasskey(page, initialAuth, "端末1 PRFキー");

  // Device 1 rotates keys (dropping Device 2's PRF key from passkeyAccess.credentials).
  await page.getByRole("button", { name: "設定とセキュリティ", exact: true }).click();
  await page.getByRole("tab", { name: "セキュリティと復旧", exact: true }).click();
  await page.getByText("暗号鍵の更新", { exact: true }).click();
  await page.getByLabel("復旧キー", { exact: true }).fill(recovery);
  await expect(
    page.getByRole("button", { name: "個人保管庫の鍵を更新", exact: true }),
  ).toBeDisabled();
  await page.getByRole("button", { name: "配布先を確認", exact: true }).click();
  await expect(page.getByRole("listitem").filter({ hasText: device2.code })).toBeVisible();
  await page.getByRole("button", { name: "個人保管庫の鍵を更新", exact: true }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page.locator('[data-testid="sync-status-button"]')).toHaveAccessibleName("同期済み");

  const keysAfter = v.parse(keyResponseSchema, (await api(page, "/keys")).body);
  expect(keysAfter.bundle.vaults[0]?.keyVersion).toBe(2);
  expect(keysAfter.bundle.passkeyAccess?.keyVersion).toBe(2);
  expect(keysAfter.bundle.passkeyAccess?.credentials).toHaveLength(1);

  await page.getByLabel("ページタイトル").fill("ローテーション後メモ");
  await expect(page.locator('[data-testid="sync-status-button"]')).toHaveAccessibleName("同期済み");

  // Device 2 syncs -> locks due to new bundle -> unlocks with its dropped PRF passkey via DeviceKeyGrant fallback.
  await syncAndUnlockWithPasskey(device2.page, "ローテーション後メモ");

  await device2.page.locator(".bn-editor").click();
  await device2.page.keyboard.type("Device2 post-rotation sync");
  await expect(device2.page.locator('[data-testid="sync-status-button"]')).toHaveAccessibleName(
    "同期済み",
  );
  await expect(page.locator(".bn-editor")).toContainText("Device2 post-rotation sync");

  await device2.ctx.close();
});

async function verifyMobileNotificationNavigation(page: Page, link: string) {
  const viewport = requireValue(page.viewportSize());
  await page.setViewportSize({ width: 390, height: 844 });
  const banner = page.locator("output", { hasText: "新しい端末の承認リクエスト" });
  const review = page.getByRole("button", { name: "確認する", exact: true });
  await expect(banner).toBeVisible();

  const menu = page.getByRole("button", { name: "メニュー", exact: true });
  await menu.click();
  const sidebar = page.getByRole("dialog", { name: "サイドバー" });
  await expect(sidebar).toBeVisible();
  await expect(banner).toBeHidden();
  await expect(review).toHaveCount(0);

  // Normal sidebar dismissal restores the banner, and reopening hides it again.
  await page.keyboard.press("Escape");
  await expect(sidebar).toHaveCount(0);
  await expect(menu).toBeFocused();
  await expect(banner).toBeVisible();
  await expect(review).toBeVisible();

  await menu.click();
  await expect(sidebar).toBeVisible();
  await expect(banner).toBeHidden();
  await expect(review).toHaveCount(0);
  await page.keyboard.press("Tab");
  await expect
    .poll(() => sidebar.evaluate((element) => element.contains(document.activeElement)))
    .toBe(true);

  await receiveApprovalLink(page, link);
  const approval = page.getByRole("dialog", { name: "新しい端末の承認" });
  await expect(approval).toBeVisible();
  await expect
    .poll(() => approval.evaluate((element) => element.contains(document.activeElement)))
    .toBe(true);
  await approval.getByRole("button", { name: "閉じる", exact: true }).click();
  await expect(approval).toHaveCount(0);
  await expect(sidebar).toBeVisible();
  await expect(banner).toBeHidden();
  await expect(review).toHaveCount(0);
  await expect
    .poll(() => sidebar.evaluate((element) => element.contains(document.activeElement)))
    .toBe(true);

  await page.keyboard.press("Escape");
  await expect(sidebar).toHaveCount(0);
  await expect(menu).toBeFocused();
  await expect(banner).toBeVisible();
  await expect(review).toBeVisible();
  await review.click();
  await expect(approval).toBeVisible();
  await approval.getByRole("button", { name: "閉じる", exact: true }).click();
  await expect(approval).toHaveCount(0);
  await expect(review).toBeFocused();
  await page.setViewportSize(viewport);
}

async function receiveApprovalLink(page: Page, link: string) {
  await page.evaluate((url) => {
    window.history.replaceState(window.history.state, "", "/");
    window.location.hash = new URL(url).hash;
  }, link);
  await expect.poll(() => page.evaluate(() => window.location.hash)).toBe("");
}

test("in-app WebSocket approval notification, multi-pending distinction, and explicit mutual confirmation", async ({
  page,
  browser,
}) => {
  const { auth: initialAuth } = await createSyncedAccount(page, true);
  await page.getByLabel("ページタイトル").fill("WS承認通知メモ");
  await expect(page.locator('[data-testid="sync-status-button"]')).toHaveAccessibleName("同期済み");

  // A notification may arrive while a settings dialog is already open.
  const settingsButton = page.getByRole("button", { name: "設定とセキュリティ", exact: true });
  await settingsButton.click();
  const settings = page.getByRole("dialog", { name: "設定とセキュリティ" });
  await expect(settings).toBeVisible();
  const device2 = await openNewDeviceContext(browser, initialAuth, false);
  await copyCredentials(device2.auth, initialAuth);
  await expect(settings).toBeVisible();
  await settings.getByRole("button", { name: "閉じる", exact: true }).click();
  const banner = page.getByRole("status").filter({ hasText: "新しい端末の承認リクエスト" });
  await expect(banner).toBeVisible();
  const device3 = await openNewDeviceContext(browser, initialAuth, false);
  await copyCredentials(device3.auth, initialAuth);

  // Approved device automatically sees the WS-driven notification banner (2 pending requests)
  await expect(banner).toContainText("2件");
  await settingsButton.click();
  await expect(settings).toBeVisible();
  await settings.getByRole("tab", { name: "アカウントと端末", exact: true }).click();
  await page.keyboard.press("Escape");
  await expect(settings).toHaveCount(0);
  await expect(settingsButton).toBeFocused();
  await expect(banner).toContainText("2件");

  await verifyMobileNotificationNavigation(page, await copyDeviceApprovalLink(device2.page));
  const review = banner.getByRole("button", { name: "確認する", exact: true });
  await review.click();
  const dialog = page.getByRole("dialog", { name: "新しい端末の承認" });
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "閉じる", exact: true }).click();
  await expect(review).toBeFocused();
  await review.click();
  const picker = dialog.getByRole("group", { name: "承認待ちの端末" });
  const options = picker.getByRole("radio");
  await expect(options).toHaveCount(2);
  await expect(options.first()).toBeChecked();

  // Select the non-default device regardless of the ordering of the pending list.
  const device2Option = picker.getByRole("radio", {
    name: new RegExp(device2.deviceId.slice(0, 8)),
  });
  const target = (await device2Option.isChecked()) ? device3 : device2;
  const remaining = target === device2 ? device3 : device2;
  const targetOption = picker.getByRole("radio", {
    name: new RegExp(target.deviceId.slice(0, 8)),
  });
  const remainingOption = picker.getByRole("radio", {
    name: new RegExp(remaining.deviceId.slice(0, 8)),
  });

  await openManualApproval(target.page);
  await target.page.getByText("リンクを開けない場合", { exact: true }).click();
  const request = await target.page
    .getByRole("textbox", { name: "承認リクエスト", exact: true })
    .inputValue();
  expect(request).toBeTruthy();

  const approvalRequests: string[] = [];
  page.on("request", (req) => {
    const path = new URL(req.url()).pathname;
    if (/^\/api\/devices\/[^/]+\/approve$/.test(path)) approvalRequests.push(path);
  });

  await expect(targetOption).not.toBeChecked();
  await targetOption.click();
  await expect(targetOption).toBeChecked();
  await expect(remainingOption).not.toBeChecked();
  await expect(options).toHaveCount(2);
  const requestField = dialog.getByRole("textbox", { name: "承認リクエスト", exact: true });
  await requestField.fill(request);
  const remainingLink = await copyDeviceApprovalLink(remaining.page);
  await receiveApprovalLink(page, remainingLink);
  await expect(requestField).toHaveValue(request);
  await expect(
    page.getByText("新しい端末から直接受け取ったリンクであることを確認してください。"),
  ).toHaveCount(0);
  await expect(remainingOption).not.toBeChecked();
  expect(approvalRequests).toEqual([]);

  await dialog.getByRole("button", { name: "この端末を承認", exact: true }).click();
  const confirmationField = dialog.getByRole("textbox", { name: "承認確認情報", exact: true });
  await expect(confirmationField).toBeVisible();
  await expect(confirmationField).not.toHaveValue("");
  const confirmation = await confirmationField.inputValue();
  await receiveApprovalLink(page, remainingLink);
  await expect(confirmationField).toHaveValue(confirmation);
  expect(approvalRequests).toEqual([`/api/devices/${target.deviceId}/approve`]);

  const devices = v.parse(v.array(deviceSchema), (await api(page, "/devices")).body);
  expect(devices.find((device) => device.id === target.deviceId)?.status).toBe("approved");
  expect(devices.find((device) => device.id === remaining.deviceId)?.status).toBe("pending");
  await dialog.getByRole("button", { name: "閉じる", exact: true }).click();
  await expect(
    dialog.getByText("新しい端末から直接受け取ったリンクであることを確認してください。"),
  ).toBeVisible();
  await expect
    .poll(() => dialog.evaluate((element) => element.contains(document.activeElement)))
    .toBe(true);
  await dialog.getByRole("button", { name: "閉じる", exact: true }).click();
  await expect(banner).toBeVisible();

  // Server approval alone leaves the vault locked until the confirmation is entered.
  await copyCredentials(initialAuth, target.auth);
  await expect(target.page.getByRole("textbox", { name: "承認確認情報", exact: true })).toHaveValue(
    "",
  );
  await expect(target.page.getByLabel("ページタイトル")).toHaveCount(0);
  await confirmDeviceApproval(target.page, confirmation);
  await expect(target.page.getByLabel("ページタイトル")).toHaveValue("WS承認通知メモ");
  await copyCredentials(target.auth, initialAuth);

  // The other device remains pending and receives no periodic /api/me polling.
  await expect(
    remaining.page.getByRole("heading", { name: "この端末を承認する", exact: true }),
  ).toBeVisible();
  await expect(remaining.page.getByLabel("ページタイトル")).toHaveCount(0);
  expect((await api(remaining.page, "/keys")).status).toBe(403);
  let pendingMePolls = 0;
  remaining.page.on("request", (req) => {
    if (new URL(req.url()).pathname === "/api/me") pendingMePolls++;
  });
  await remaining.page.waitForTimeout(6000);
  expect(pendingMePolls).toBe(0);

  // Reopen the picker for the remaining device and verify immediate WS rejection.
  await banner.getByRole("button", { name: "確認する", exact: true }).click();
  await expect(picker).toHaveCount(0);
  await dialog.getByRole("button", { name: "拒否", exact: true }).click();
  await expect(dialog.getByText("端末の承認を拒否しました", { exact: true })).toBeVisible();
  await expect(
    remaining.page.getByText(
      "この端末の承認リクエストは拒否されたか、無効になりました。もう一度ログインしてください。",
    ),
  ).toBeVisible();
  await remaining.ctx.close();
  await dialog.getByRole("button", { name: "閉じる", exact: true }).click();
  await expect(banner).toHaveCount(0);
  await expect(settingsButton).toBeFocused();

  // Reloading the pending device preserves its local request.
  const device4 = await openNewDeviceContext(browser, initialAuth, false);
  await copyCredentials(device4.auth, initialAuth);
  const device4Link = await copyDeviceApprovalLink(device4.page);
  await device4.page.reload();
  await human(device4.page);
  await expect(
    device4.page.getByRole("heading", { name: "この端末を承認する", exact: true }),
  ).toBeVisible();
  await expect(banner).toBeVisible();
  const staleConfirmation = await approveDeviceFromLink(page, device4Link);
  await copyCredentials(initialAuth, device4.auth);

  const keys = v.parse(keyResponseSchema, (await api(page, "/keys")).body);
  expect(
    (await api(page, "/keys", { bundle: keys.bundle, baseVersion: keys.version })).status,
  ).toBe(200);
  await confirmDeviceApproval(device4.page, staleConfirmation);
  await expect(device4.page.getByRole("alert")).toContainText("承認確認情報が古いか一致しません");
  await expect(device4.page.getByLabel("ページタイトル")).toHaveCount(0);
  await device4.page.getByRole("button", { name: "エラーを閉じる", exact: true }).click();

  await device4.page.getByRole("button", { name: "承認リンクを作り直す", exact: true }).click();
  await expect(
    device4.page.getByRole("textbox", { name: "承認確認情報", exact: true }),
  ).toHaveValue("");
  const renewedLink = await copyDeviceApprovalLink(device4.page);
  expect(renewedLink).not.toBe(device4Link);
  await copyCredentials(device4.auth, initialAuth);
  const syncedKeys = page.waitForResponse(
    (response) => response.url().endsWith("/api/keys") && response.request().method() === "GET",
  );
  await runSyncStatusAction(page);
  expect((await syncedKeys).ok()).toBe(true);
  const renewedConfirmation = await approveDeviceFromLink(page, renewedLink);
  await copyCredentials(initialAuth, device4.auth);
  await confirmDeviceApproval(device4.page, renewedConfirmation);
  await expect(device4.page.getByLabel("ページタイトル")).toHaveValue("WS承認通知メモ");

  // Lock device4 and verify lock screen clears notification state and unlocks with Passkey
  await device4.page.getByRole("button", { name: "ロック", exact: true }).click();
  await expect(
    device4.page.getByRole("button", { name: "パスキーで開く", exact: true }),
  ).toBeVisible();

  await target.ctx.close();
  await device4.ctx.close();
});

test("revoking an open device locks its vault across tabs, preserves offline recovery, and supports self-revocation lock", async ({
  page,
  browser,
}) => {
  const { auth: initialAuth, recovery } = await createSyncedAccount(page, true);
  await page.getByLabel("ページタイトル").fill("端末失効ロックテスト");
  await page.locator(".bn-editor").click();
  await page.keyboard.type("秘密の本文");
  await expect(page.locator('[data-testid="sync-status-button"]')).toHaveAccessibleName("同期済み");

  // Approve Device 2 and Device 3
  const device2 = await openNewDeviceContext(browser, initialAuth, false);
  await copyCredentials(device2.auth, initialAuth);
  const device2Confirmation = await approveDeviceRequest(page, device2);
  await copyCredentials(initialAuth, device2.auth);
  await confirmDeviceApproval(device2.page, device2Confirmation);
  await expect(device2.page.getByLabel("ページタイトル")).toHaveValue("端末失効ロックテスト");

  const device3 = await openNewDeviceContext(browser, initialAuth, false);
  await copyCredentials(device3.auth, initialAuth);
  const device3Confirmation = await approveDeviceRequest(page, device3);
  await copyCredentials(initialAuth, device3.auth);
  await confirmDeviceApproval(device3.page, device3Confirmation);
  await expect(device3.page.getByLabel("ページタイトル")).toHaveValue("端末失効ロックテスト");

  // Open a sibling tab in Device 2's browser context (Gate shows locked passkey unlock while session is active)
  const device2Sibling = await device2.ctx.newPage();
  await device2Sibling.goto("/");
  await human(device2Sibling);
  await expect(
    device2Sibling.getByRole("button", { name: "パスキーで開く", exact: true }),
  ).toBeVisible();

  await createTeamAndReturnToPersonal(page);

  // Revoke Device 2 from Device 1 -> Device 2 locks immediately and sibling tab clears its session
  await openDeviceSettings(page);
  await page
    .getByTestId("device-row")
    .filter({ hasText: device2.deviceId.slice(0, 8) })
    .getByRole("button", { name: "失効", exact: true })
    .click();
  await expect(page.getByText("端末を更新しました", { exact: true })).toBeVisible();
  await page.getByRole("dialog").getByRole("button", { name: "鍵の更新を確認" }).click();
  const rotation = page.getByRole("dialog", { name: "端末失効後の鍵更新" });
  await expect(rotation.getByRole("button", { name: "鍵を更新するチーム" })).toHaveCount(0);
  await rotation.getByLabel("復旧キー", { exact: true }).fill(recovery);
  await rotation.getByRole("button", { name: "配布先を確認" }).click();
  await expect(rotation.getByRole("listitem").filter({ hasText: device3.code })).toBeVisible();
  await expect(rotation.getByRole("listitem").filter({ hasText: device2.code })).toHaveCount(0);
  await rotation.getByRole("button", { name: "個人保管庫の鍵を更新" }).click();
  await expect(page.getByText("個人保管庫の鍵を更新しました", { exact: true })).toBeVisible();
  const keys = v.parse(keyResponseSchema, (await api(page, "/keys")).body);
  expect(keys.bundle.passkeyAccess?.keyVersion).toBe(2);
  expect(keys.bundle.vaults.find((vault) => vault.kind === "notes")?.keyVersion).toBe(2);

  await page.getByRole("button", { name: "鍵の更新を確認" }).click();
  await rotation.getByRole("button", { name: "鍵を更新するチーム", exact: true }).click();
  await expect(page.locator('button[aria-label^="ワークスペースを切り替え"]')).toHaveText(
    "鍵を更新するチーム",
  );
  await page.getByRole("button", { name: "全員への共有を停止して鍵を更新" }).click();
  await expect(page.getByText("共有を停止して鍵を更新しました", { exact: true })).toBeVisible();
  const shared = v.parse(v.array(workspaceSchema), (await api(page, "/workspaces")).body);
  expect(shared.find((workspace) => workspace.access)).toMatchObject({
    keyVersion: 2,
    access: { keyVersion: 2 },
  });
  await page.getByRole("button", { name: "閉じる", exact: true }).click();
  await expect(page.getByRole("button", { name: "鍵の更新を確認" })).toHaveCount(0);

  await expect(
    device2.page.getByRole("heading", { name: "保管庫にログイン", exact: true }),
  ).toBeVisible();
  await expect(device2.page.getByLabel("ページタイトル")).toHaveCount(0);
  await expect(device2.page.getByText("秘密の本文")).toHaveCount(0);
  await expect(
    device2.page.getByText("この端末は失効されたため保管庫をロックしました", { exact: false }),
  ).toBeVisible();
  await expect(
    device2Sibling.getByRole("button", { name: "パスキーで開く", exact: true }),
  ).toBeVisible();

  // Revoked Device 2 can still unlock offline with the recovery key
  await device2.ctx.setOffline(true);
  await device2.page.getByText("別の方法を使用", { exact: true }).click();
  await device2.page.getByRole("button", { name: "アクセスを回復する", exact: true }).click();
  await device2.page.getByLabel("復旧キー", { exact: true }).fill(recovery);
  await device2.page.getByRole("button", { name: "保管庫を解除", exact: true }).click();
  await expect(device2.page.getByLabel("ページタイトル")).toHaveValue("端末失効ロックテスト");
  await expect(device2.page.locator(".bn-editor")).toContainText("秘密の本文");
  await device2.ctx.setOffline(false);
  await device2.ctx.close();

  // Self-device revocation on Device 1 immediately locks Device 1 and clears plaintext UI
  await openDeviceSettings(page);
  await page
    .getByTestId("device-row")
    .filter({ hasText: "この端末 ·" })
    .getByRole("button", { name: "失効", exact: true })
    .click();
  await expect(page.getByRole("heading", { name: "保管庫にログイン", exact: true })).toBeVisible();
  await expect(page.getByLabel("ページタイトル")).toHaveCount(0);
  await expect(page.getByText("秘密の本文")).toHaveCount(0);
  await expect(
    page.getByText("この端末は失効されたため保管庫をロックしました", { exact: false }),
  ).toBeVisible();

  await device3.ctx.close();
});

test("recovers cleanly from pending manual check, transient /api/me 503 after approval, and multi-tab 2FA recovery", async ({
  page,
  browser,
}) => {
  const { auth: initialAuth, recovery } = await createSyncedAccount(page, true);
  await page.getByLabel("ページタイトル").fill("WS復旧収束テスト");
  await expect(page.locator('[data-testid="sync-status-button"]')).toHaveAccessibleName("同期済み");

  // 1. Valid pending manual check must not display rejected/invalid notice
  const device2 = await openNewDeviceContext(browser, initialAuth, false);
  await copyCredentials(device2.auth, initialAuth);
  await device2.page.getByText("承認が反映されない場合", { exact: true }).click();
  await device2.page.getByRole("button", { name: "承認状態を確認", exact: true }).click();
  await expect(
    device2.page.getByRole("heading", { name: "この端末を承認する", exact: true }),
  ).toBeVisible();
  await expect(device2.page.getByText(/拒否されたか、無効になりました/)).toHaveCount(0);

  // 2. Transient /api/me 503 right after WS approval automatically retries and converges
  let failMeOnce = true;
  await device2.page.route("**/api/me", async (route) => {
    if (failMeOnce) {
      failMeOnce = false;
      await route.fulfill({ status: 503, json: { error: "SERVER_BUSY" } });
      return;
    }
    await route.continue();
  });
  const confirmation = await approveDeviceRequest(page, device2);
  await copyCredentials(initialAuth, device2.auth);
  await confirmDeviceApproval(device2.page, confirmation);
  await expect(device2.page.getByLabel("ページタイトル")).toHaveValue("WS復旧収束テスト");

  // 3. Multi-tab 2FA recovery notifies sibling pending tab and revokes peer devices
  const device3 = await openNewDeviceContext(browser, initialAuth, false);
  await copyCredentials(device3.auth, initialAuth);
  const device3Tab2 = await device3.ctx.newPage();
  await device3Tab2.goto("/");
  await expect(
    device3Tab2.getByRole("heading", { name: "この端末を承認する", exact: true }),
  ).toBeVisible();

  await device3.page.getByText("承認済み端末が使えない場合", { exact: true }).click();
  await device3.page.getByLabel("復旧キー", { exact: true }).fill(recovery);
  await device3.page.getByRole("button", { name: "復旧キーでこの端末を承認", exact: true }).click();
  await expect(device3.page.getByLabel("ページタイトル")).toHaveValue("WS復旧収束テスト");

  await expect(
    device3Tab2.getByRole("heading", { name: "この端末を承認する", exact: true }),
  ).toHaveCount(0);
  await expect(
    device3Tab2.getByRole("button", { name: "パスキーで開く", exact: true }),
  ).toBeVisible();
  expect((await api(device2.page, "/me")).status).toBe(401);

  await device2.ctx.close();
  await device3.ctx.close();
});

async function assertRecoveryNegativeCases(params: {
  page: Page;
  device2Page: Page;
  device3Page: Page;
  wrongRecoveryKey: string;
}) {
  const { page, device2Page, device3Page, wrongRecoveryKey } = params;
  // Approved device cannot initiate recovery
  expect(await api(page, "/devices/recover/options", {})).toMatchObject({
    status: 409,
    body: { error: "DEVICE_APPROVAL_CONFLICT" },
  });

  // Malformed and wrong 43-char recovery keys are rejected; device3 stays pending and peers stay approved
  await device3Page.getByText("承認済み端末が使えない場合", { exact: true }).click();
  await device3Page.getByLabel("復旧キー", { exact: true }).fill("invalid-short-key");
  await device3Page.getByRole("button", { name: "復旧キーでこの端末を承認", exact: true }).click();
  await expect(device3Page.getByRole("alert")).toContainText("復旧キーの形式");
  await device3Page.getByRole("button", { name: "エラーを閉じる", exact: true }).click();

  const wrongKeyVerify = device3Page.waitForResponse((res) =>
    res.url().endsWith("/api/devices/recover/verify"),
  );
  await device3Page.getByLabel("復旧キー", { exact: true }).fill(wrongRecoveryKey);
  await device3Page.getByRole("button", { name: "復旧キーでこの端末を承認", exact: true }).click();
  expect((await wrongKeyVerify).status()).toBe(400);
  await expect(device3Page.getByRole("alert")).toContainText("復旧キーが正しくありません");
  await device3Page.getByRole("button", { name: "エラーを閉じる", exact: true }).click();

  expect((await api(device3Page, "/keys")).status).toBe(403);
  expect((await api(page, "/me")).status).toBe(200);
  expect((await api(device2Page, "/me")).status).toBe(200);
}

async function verifyInterruptedRecoveryAndReissue(params: {
  page: Page;
  device2Page: Page;
  device3Page: Page;
  recovery: string;
}) {
  const { page, device2Page, device3Page, recovery } = params;
  let capturedVerifyPayload: unknown;
  device3Page.on("request", (req) => {
    if (req.url().endsWith("/api/devices/recover/verify") && req.method() === "POST") {
      capturedVerifyPayload = req.postDataJSON();
    }
  });
  await device3Page.route(
    "**/api/devices/grant/self",
    (route) => route.fulfill({ status: 503, json: { error: "SERVER_BUSY" } }),
    { times: 1 },
  );

  await device3Page.getByLabel("復旧キー", { exact: true }).fill(recovery);
  await device3Page.getByRole("button", { name: "復旧キーでこの端末を承認", exact: true }).click();
  await expect(device3Page.getByLabel("ページタイトル")).toHaveValue("全端末喪失E2Eメモ");
  await expect(device3Page.locator(".bn-editor")).toContainText("復旧で復号される本文");
  await device3Page.getByRole("button", { name: "鍵の更新を確認" }).click();
  const rotation = device3Page.getByRole("dialog", { name: "端末失効後の鍵更新" });
  await expect(rotation.getByLabel("復旧キー", { exact: true })).toHaveValue("");
  await rotation.getByRole("button", { name: "配布先を確認" }).click();
  await expect(rotation.getByRole("listitem")).toHaveCount(1);
  await rotation.getByRole("button", { name: "閉じる", exact: true }).click();

  // Both previous approved devices are revoked and locked cleanly
  for (const lostPage of [page, device2Page]) {
    await expect(
      lostPage.getByRole("heading", { name: "保管庫にログイン", exact: true }),
    ).toBeVisible();
    await expect(lostPage.getByLabel("ページタイトル")).toHaveCount(0);
    expect((await api(lostPage, "/me")).status).toBe(401);
  }

  // Replaying the captured /devices/recover/verify payload must fail
  expect((await api(device3Page, "/devices/recover/verify", capturedVerifyPayload)).status).toBe(
    400,
  );

  // Reloading device3 after interrupted self-grant leaves hasGrant: false; non-PRF Passkey unlock guides to recovery unlock
  await device3Page.reload();
  await human(device3Page);
  expect(v.parse(sessionSchema, (await api(device3Page, "/me")).body).hasGrant).toBe(false);
  await device3Page.getByRole("button", { name: "パスキーで開く", exact: true }).click();
  await expect(device3Page.getByRole("alert")).toContainText("この端末の鍵共有データがありません");
  await device3Page.getByRole("button", { name: "エラーを閉じる", exact: true }).click();

  // Unlocking via recovery key re-issues self-grant, enabling subsequent non-PRF Passkey unlock
  await device3Page.getByText("別の方法を使用", { exact: true }).click();
  await device3Page.getByRole("button", { name: "アクセスを回復する", exact: true }).click();
  await device3Page.getByLabel("復旧キー", { exact: true }).fill(recovery);
  await device3Page.getByRole("button", { name: "保管庫を解除", exact: true }).click();
  await expect(device3Page.getByLabel("ページタイトル")).toHaveValue("全端末喪失E2Eメモ");
  await expect
    .poll(async () => v.parse(sessionSchema, (await api(device3Page, "/me")).body).hasGrant)
    .toBe(true);

  await device3Page.getByRole("button", { name: "ロック", exact: true }).click();
  await device3Page.getByRole("button", { name: "パスキーで開く", exact: true }).click();
  await expect(device3Page.getByLabel("ページタイトル")).toHaveValue("全端末喪失E2Eメモ");
  await device3Page.getByLabel("ページタイトル").fill("復旧後更新メモ");
  await expect(device3Page.locator('[data-testid="sync-status-button"]')).toHaveAccessibleName(
    "同期済み",
  );
}

test("full total-device-loss 2FA recovery, negative checks, interrupted grant re-issuance, and non-revoking recovery", async ({
  page,
  browser,
}) => {
  const { auth: auth1, recovery } = await createSyncedAccount(page, true);
  await page.getByLabel("ページタイトル").fill("全端末喪失E2Eメモ");
  await page.locator(".bn-editor").click();
  await page.keyboard.type("復旧で復号される本文");
  await expect(page.locator('[data-testid="sync-status-button"]')).toHaveAccessibleName("同期済み");

  // Create an unrelated account to obtain a valid-format wrong 43-char recovery key
  const otherCtx = await newClientContext(browser, undefined, `other-${crypto.randomUUID()}`);
  const otherPage = await otherCtx.newPage();
  const { recovery: wrongRecoveryKey } = await createSyncedAccount(otherPage, true);
  await otherCtx.close();

  // Approve Device 2 so multiple approved devices exist before total loss
  const device2 = await openNewDeviceContext(browser, auth1, false);
  await copyCredentials(device2.auth, auth1);
  const confirmation = await approveDeviceRequest(page, device2);
  await copyCredentials(auth1, device2.auth);
  await confirmDeviceApproval(device2.page, confirmation);
  await expect(device2.page.getByLabel("ページタイトル")).toHaveValue("全端末喪失E2Eメモ");

  // Device 3 (non-PRF) runs negative checks then interrupted recovery + self-grant re-issuance
  const device3 = await openNewDeviceContext(browser, auth1, false);
  await assertRecoveryNegativeCases({
    page,
    device2Page: device2.page,
    device3Page: device3.page,
    wrongRecoveryKey,
  });
  await verifyInterruptedRecoveryAndReissue({
    page,
    device2Page: device2.page,
    device3Page: device3.page,
    recovery,
  });

  // Device 4 recovers with revokeOtherDevices unchecked -> Device 3 remains approved
  const device4 = await openNewDeviceContext(browser, device3.auth, false);
  await device4.page.getByText("承認済み端末が使えない場合", { exact: true }).click();
  await device4.page.getByLabel("他の端末をすべて失効させる").uncheck();
  await device4.page.getByLabel("復旧キー", { exact: true }).fill(recovery);
  await device4.page.getByRole("button", { name: "復旧キーでこの端末を承認", exact: true }).click();
  await expect(device4.page.getByLabel("ページタイトル")).toHaveValue("復旧後更新メモ");
  await expect(device4.page.getByRole("button", { name: "鍵の更新を確認" })).toHaveCount(0);
  expect((await api(device3.page, "/me")).status).toBe(200);

  await device2.ctx.close();
  await device3.ctx.close();
  await device4.ctx.close();
});

async function supplyApprovalCamera(page: Page, imageUrl: string) {
  await page.evaluate((src) => {
    Object.defineProperty(navigator.mediaDevices, "getUserMedia", {
      configurable: true,
      value: async () => {
        const image = new Image();
        image.src = src;
        await image.decode();
        const canvas = document.createElement("canvas");
        canvas.width = 640;
        canvas.height = 480;
        const context = canvas.getContext("2d");
        if (!context) throw new Error("Camera fixture canvas unavailable");
        const draw = () => {
          context.fillStyle = "white";
          context.fillRect(0, 0, canvas.width, canvas.height);
          context.imageSmoothingEnabled = false;
          context.drawImage(image, 100, 20, 440, 440);
        };
        draw();
        const stream = canvas.captureStream(10);
        const timer = setInterval(() => {
          if (!stream.active) clearInterval(timer);
          else draw();
        }, 100);
        return stream;
      },
    });
  }, imageUrl);
}

test("approves and unlocks a new device through the real QR decoder and a virtual camera", async ({
  page,
  browser,
}) => {
  const { auth } = await createSyncedAccount(page, true);
  const peer = await openNewDeviceContext(browser, auth, false);
  try {
    const reauth: string[] = [];
    peer.page.on("request", (request) => {
      if (request.url().includes("/api/auth/reauth/")) reauth.push(request.url());
    });
    const qr = peer.page.getByRole("img", { name: "新しい端末の承認QRコード" });
    await expect(qr).toBeVisible();
    await supplyApprovalCamera(page, requireValue(await qr.getAttribute("src")));
    await copyCredentials(peer.auth, auth);
    await openDeviceSettings(page);
    await page.getByRole("button", { name: "承認QRコードを読み取る", exact: true }).click();
    const approve = page.getByRole("button", { name: "この端末を承認", exact: true });
    await expect(approve).toBeEnabled();
    await approve.click();
    await expect
      .poll(async () => v.parse(sessionSchema, (await api(peer.page, "/me")).body).approved)
      .toBe(true);
    await expect(peer.page.getByLabel("ページタイトル")).toBeVisible();
    expect(reauth).toEqual([]);
  } finally {
    await peer.ctx.close();
  }
});

test("preserves an existing QR across tabs and requires explicit renewal after a fresh login", async ({
  page,
  browser,
}) => {
  const { auth } = await createSyncedAccount(page, true);
  const peer = await openNewDeviceContext(browser, auth, false);
  const target = peer.page;
  const qrName = "新しい端末の承認QRコード";
  const renewName = "QRコードを作り直す";
  const registrations: string[] = [];
  try {
    const originalLink = await copyOobApprovalLink(target);
    const originalId = requireValue(new URL(originalLink).hash.split(".")[1]);
    const originalQr = requireValue(
      await target.getByRole("img", { name: qrName }).getAttribute("src"),
    );
    const sibling = await peer.ctx.newPage();
    for (const tab of [target, sibling]) {
      tab.on("request", (request) => {
        if (request.url().endsWith("/api/devices/approval/register")) {
          registrations.push(request.url());
        }
      });
    }
    await sibling.goto("/");
    await expect(sibling.getByRole("button", { name: renewName })).toBeVisible();
    await expect(sibling.getByRole("img", { name: qrName })).toHaveCount(0);
    await expect(target.getByRole("img", { name: qrName })).toHaveAttribute("src", originalQr);
    expect((await api(page, `/devices/approval/${originalId}`)).status).toBe(200);
    expect(registrations).toHaveLength(0);
    await sibling.close();

    const signInAgain = async () => {
      expect((await api(target, "/logout", {})).status).toBe(200);
      await target.reload();
      await human(target);
      await target.getByRole("button", { name: "パスキーで開く", exact: true }).click();
      await expect(target.getByRole("heading", { name: "この端末を承認する" })).toBeVisible();
      expect((await api(target, "/me")).body).toMatchObject({
        deviceId: peer.deviceId,
        approved: false,
      });
    };
    await signInAgain();
    await expect(target.getByText(/作り直すと前のQRコードと承認リンクは無効/)).toBeVisible();
    await expect(target.getByRole("img", { name: qrName })).toHaveCount(0);
    expect(registrations).toHaveLength(0);
    await target.getByRole("button", { name: renewName, exact: true }).click();
    await expect(target.getByRole("img", { name: qrName })).toBeVisible();
    await expect(target.getByRole("img", { name: qrName })).not.toHaveAttribute("src", originalQr);
    expect(registrations).toHaveLength(1);
    expect((await api(page, `/devices/approval/${originalId}`)).status).toBe(404);

    await openManualApproval(target);
    const manualLink = await copyDeviceApprovalLink(target);
    await signInAgain();
    await expect(target.getByRole("img", { name: qrName })).toHaveCount(0);
    expect(await copyDeviceApprovalLink(target)).toBe(manualLink);
    expect(registrations).toHaveLength(1);
  } finally {
    await peer.ctx.close();
  }
});

test("prompts only on an explicit retry when the server requires fresh authentication after QR approval", async ({
  page,
  browser,
}) => {
  const { auth } = await createSyncedAccount(page, true);
  const peer = await openNewDeviceContext(browser, auth, false);
  try {
    let reauth = 0;
    peer.page.on("request", (request) => {
      if (request.url().endsWith("/api/auth/reauth/options")) reauth++;
    });
    await peer.page.route(
      "**/api/devices/grant/options",
      (route) => route.fulfill({ status: 403, json: { error: "REAUTH_REQUIRED" } }),
      { times: 1 },
    );
    const qr = peer.page.getByRole("img", { name: "新しい端末の承認QRコード" });
    await expect(qr).toBeVisible();
    await supplyApprovalCamera(page, requireValue(await qr.getAttribute("src")));
    await copyCredentials(peer.auth, auth);
    await openDeviceSettings(page);
    await page.getByRole("button", { name: "承認QRコードを読み取る", exact: true }).click();
    const grantDenied = peer.page.waitForResponse(
      (response) =>
        response.url().endsWith("/api/devices/grant/options") && response.status() === 403,
    );
    await page.getByRole("button", { name: "この端末を承認", exact: true }).click();
    await grantDenied;
    expect(reauth).toBe(0);
    await expect(peer.page.getByLabel("ページタイトル")).toHaveCount(0);
    await copyCredentials(auth, peer.auth);
    await peer.page.getByRole("button", { name: "パスキーで開く", exact: true }).click();
    await expect(peer.page.getByLabel("ページタイトル")).toBeVisible();
    expect(reauth).toBe(1);
  } finally {
    await peer.ctx.close();
  }
});

test("recovers a lost OOB approval response by direct pairing after the new device has unlocked", async ({
  page,
  browser,
}) => {
  const { auth, recovery } = await createSyncedAccount(page, true);
  const peer = await openNewDeviceContext(browser, auth, false);
  try {
    await expect(peer.page.getByRole("img", { name: "新しい端末の承認QRコード" })).toBeVisible();
    const link = await copyOobApprovalLink(peer.page);
    await copyCredentials(peer.auth, auth);
    const dialog = await openDeviceApprovalLink(page, link);
    await page.route(
      `**/api/devices/${peer.deviceId}/approve`,
      async (route) => {
        const response = await route.fetch();
        expect(response.ok()).toBe(true);
        await route.abort();
      },
      { times: 1 },
    );
    await peer.ctx.setOffline(true);
    await dialog.getByRole("button", { name: "この端末を承認", exact: true }).click();
    await expect
      .poll(async () => (await api(page, "/devices")).body)
      .toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: peer.deviceId, status: "approved" }),
        ]),
      );
    await peer.ctx.setOffline(false);
    await expect
      .poll(async () => v.parse(sessionSchema, (await api(peer.page, "/me")).body).approved)
      .toBe(true);
    await copyCredentials(auth, peer.auth);
    await expect(peer.page.getByLabel("ページタイトル")).toBeVisible();
    await openDeviceSettings(peer.page);
    await peer.page.getByText("別の端末と公開鍵を照合する", { exact: true }).click();
    await peer.page.getByRole("button", { name: "この端末の照合情報を表示", exact: true }).click();
    const code = await peer.page
      .getByRole("textbox", { name: "この端末の照合情報", exact: true })
      .inputValue();
    await dialog.getByRole("button", { name: "閉じる", exact: true }).last().click();
    await copyCredentials(peer.auth, auth);
    await openDeviceSettings(page);
    await page.getByText("別の端末と公開鍵を照合する", { exact: true }).click();
    await page.getByRole("textbox", { name: "相手の端末の照合情報", exact: true }).fill(code);
    await page.getByRole("button", { name: "相手の端末を照合", exact: true }).click();
    await expect(page.getByText("相手の端末の公開鍵を保存しました", { exact: true })).toBeVisible();
    await page.getByRole("tab", { name: "セキュリティと復旧", exact: true }).click();
    await page.getByText("暗号鍵の更新", { exact: true }).click();
    await page.getByLabel("復旧キー", { exact: true }).fill(recovery);
    await page.getByRole("button", { name: "配布先を確認", exact: true }).click();
    await expect(page.getByRole("listitem").filter({ hasText: peer.code })).toBeVisible();
    const updated = page.waitForResponse(
      (response) => response.url().endsWith("/api/keys") && response.request().method() === "POST",
    );
    await page.getByRole("button", { name: "個人保管庫の鍵を更新", exact: true }).click();
    expect((await updated).status()).toBe(200);
    const keys = v.parse(keyResponseSchema, (await api(page, "/keys")).body);
    expect(keys.bundle.passkeyAccess?.keyVersion).toBe(2);
  } finally {
    await peer.ctx.close();
  }
});
test("requires explicit confirmation and dedicated reauthentication before cloud erasure", async ({
  page,
}) => {
  await createSyncedAccount(page);
  await expect(page.getByTestId("sync-status-button")).toHaveAccessibleName("同期済み");
  await page.getByRole("button", { name: "設定とセキュリティ", exact: true }).click();
  await page.getByRole("tab", { name: /バックアップ/ }).click();
  await page.getByRole("button", { name: "退会対象を確認" }).click();
  const commit = page.getByRole("button", { name: "退会を確定" });
  await expect(commit).toBeDisabled();
  await page.getByLabel(/DELETE/).fill("DELETE");
  const committed = page.waitForResponse((r) => r.url().endsWith("/erasure/commit"));
  await commit.click();
  expect((await committed).status()).toBe(200);
  await page.getByRole("button", { name: /退会の処理状況を確認/ }).click();
  await expect(page.getByText("クラウドデータの消去が完了しました")).toBeVisible();
  await expect.poll(async () => (await api(page, "/me")).status).toBe(401);
});

test("未選択の同期メモの本文と添付を取得しオフラインで開く", async ({ page, browser }) => {
  const { auth, recovery } = await createSyncedAccount(page);
  const device = await openNewDeviceContext(browser, auth, false);
  const writer = device.page;
  try {
    await copyCredentials(device.auth, auth);
    const confirmation = await approveDeviceRequest(page, device);
    await copyCredentials(auth, device.auth);
    await confirmDeviceApproval(writer, confirmation);
    await expect(writer.getByLabel("ページタイトル")).toHaveValue("使い方");
    await writer.getByRole("button", { name: "ページを追加", exact: true }).click();
    await writer.getByLabel("ページタイトル").fill("旅行メモ");
    await writer.getByLabel("ページ本文").click();
    await writer.keyboard.type("departure 10am");
    await writer.keyboard.press("Enter");
    await writer.keyboard.type("/");
    await writer.getByRole("listbox").getByRole("option", { name: /^画像/ }).click();
    const [chooser] = await Promise.all([
      writer.waitForEvent("filechooser"),
      writer.locator(".bn-panel").getByText("画像をアップロード", { exact: true }).click(),
    ]);
    await chooser.setFiles({
      name: "map.png",
      mimeType: "image/png",
      buffer: Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNQTX4NAAIkAXSaGkHUAAAAAElFTkSuQmCC",
        "base64",
      ),
    });
    await expect(writer.getByRole("img", { name: "map.png" })).toBeVisible();
    await expect(writer.getByTestId("sync-status-button")).toHaveAccessibleName("同期済み");
    const link = page.getByTestId("page-link-title").filter({ hasText: "旅行メモ" });
    await expect(link).toBeVisible();
    await page.getByRole("button", { name: "オフライン利用" }).click();
    const dialog = page.getByRole("dialog", { name: "オフライン利用" });
    await dialog.getByRole("button", { name: /^対象ページ/ }).click();
    await page.getByRole("option", { name: "旅行メモ" }).click();
    await expect(dialog.getByText("本文が未取得です")).toBeVisible();
    await dialog.getByRole("button", { name: "本文と添付を取得" }).click();
    await expect(dialog.getByText("この端末で利用できます")).toBeVisible();
    const release = dialog.getByRole("button", { name: "旅行メモのキャッシュを解放" });
    await expect(dialog.getByRole("listitem").filter({ hasText: "旅行メモ" })).toContainText("約 ");
    await expect(release).toBeEnabled();
    await release.click();
    await expect(dialog.getByText("本文が未取得です")).toBeVisible();
    await expect(release).toHaveCount(0);
    await dialog.getByRole("button", { name: "本文と添付を取得" }).click();
    await expect(dialog.getByText("この端末で利用できます")).toBeVisible();
    await dialog.getByRole("button", { name: "同期済みを一括解放" }).click();
    await expect(dialog.getByText("本文が未取得です")).toBeVisible();
    await dialog.getByRole("button", { name: "本文と添付を取得" }).click();
    await expect(dialog.getByText("この端末で利用できます")).toBeVisible();
    await writer.getByLabel("ページタイトル").fill("旅行メモ 更新版");
    await expect(dialog.getByText("最新化が必要です")).toBeVisible();
    await dialog.getByRole("button", { name: "本文と添付を取得" }).click();
    await expect(dialog.getByText("この端末で利用できます")).toBeVisible();
    await dialog.getByRole("button", { name: "閉じる" }).click();
    await expect(page.getByLabel("ページタイトル")).toHaveValue("使い方");
    await page.getByRole("button", { name: "ロック", exact: true }).click();
    await expect(page.getByRole("heading", { name: "保管庫のロックを解除" })).toBeVisible();
    await page.context().setOffline(true);
    if (test.info().config.configFile?.endsWith("playwright.functional-preview.config.ts")) {
      expect((await page.reload())?.fromServiceWorker()).toBe(true);
    }
    await unlockWithRecovery(page, recovery);
    await link.click();
    await expect(page.getByLabel("ページタイトル")).toHaveValue("旅行メモ 更新版");
    await expect(page.getByLabel("ページ本文")).toContainText("departure 10am");
    await expect(page.getByRole("img", { name: "map.png" })).toHaveJSProperty("naturalWidth", 1);
  } finally {
    await device.ctx.close();
  }
});

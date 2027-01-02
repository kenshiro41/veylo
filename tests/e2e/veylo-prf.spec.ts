import { expect, test, type Page } from "@playwright/test";
import * as v from "valibot";
import { unlock } from "../../packages/crypto/src/index";
import {
  accountPasskeysSchema,
  keyBundleSchema,
  keyResponseSchema,
  recordSchema,
  sessionSchema,
} from "../../packages/shared/src/index";
import {
  api,
  approveDeviceFromLink,
  confirmDeviceApproval,
  copyDeviceApprovalLink,
  createVault,
  human,
  newClientContext,
  passkey,
  registerFixtureHooks,
} from "../fixtures/browser/veylo.fixture";

registerFixtureHooks();

async function settings(page: Page) {
  await page.getByRole("button", { name: "設定とセキュリティ", exact: true }).click();
  await page.getByRole("tab", { name: "アカウントと端末", exact: true }).click();
}
async function syncedSetup(page: Page) {
  await page.getByRole("button", { name: "新しく始める", exact: true }).click();
  await page.getByRole("button", { name: "複数の端末で使う", exact: true }).click();
  const recovery = await page.getByTestId("recovery-key").innerText();
  await page.getByRole("button", { name: "保管したのでパスキーを設定", exact: true }).click();
  return recovery;
}

async function stubTurnstileWidget(page: Page) {
  await page.route(
    "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit",
    (route) =>
      route.fulfill({
        contentType: "application/javascript",
        body: `window.turnstile = (() => {
        let nextId = 0;
        const widgets = new Map();
        return {
          render(container, options) {
            const id = "test-widget-" + (++nextId);
            const wrapper = document.createElement("div");
            const button = document.createElement("button");
            button.type = "button";
            button.textContent = "安全確認を完了（テスト）";
            button.onclick = () => options.callback("test-token");
            const fail = document.createElement("button");
            fail.type = "button";
            fail.textContent = "安全確認を失敗（テスト）";
            fail.onclick = () => options["error-callback"]();
            const expire = document.createElement("button");
            expire.type = "button";
            expire.textContent = "安全確認を期限切れ（テスト）";
            expire.onclick = () => options["expired-callback"]();
            wrapper.append(button, fail, expire);
            container.append(wrapper);
            widgets.set(id, wrapper);
            return id;
          },
          remove(id) {
            widgets.get(id)?.remove();
            widgets.delete(id);
          },
        };
      })();`,
      }),
  );
  await page.route("**/api/turnstile/verify", async (route) => {
    await human(page);
    await route.fulfill({ json: { ok: true } });
  });
}

test("the safety frame cannot access the vault document, storage or cookies", async ({ page }) => {
  await stubTurnstileWidget(page);
  await page.goto("/");
  await page.evaluate(() => {
    localStorage.setItem("vault-only", "private");
    document.cookie = "vaultOnly=test; SameSite=Strict";
  });
  await page.getByRole("button", { name: "新しく始める", exact: true }).click();
  await page.getByRole("button", { name: "複数の端末で使う", exact: true }).click();
  const frame = page.frameLocator('iframe[title="安全確認（Cloudflare Turnstile）"]');
  const button = frame.getByRole("button", { name: "安全確認を完了（テスト）" });
  await expect(button).toBeVisible();
  expect(
    await button.evaluate(() => {
      let blocked = false;
      try {
        parent.document.querySelector("body");
      } catch (error) {
        blocked = error instanceof DOMException && error.name === "SecurityError";
      }
      return {
        blocked,
        origin: location.origin,
        referrer: document.referrer,
        storage: localStorage.getItem("vault-only"),
        cookie: document.cookie.includes("vaultOnly="),
        controlled: Boolean(navigator.serviceWorker.controller),
        params: [...new URLSearchParams(location.hash.slice(1)).keys()].toSorted(),
      };
    }),
  ).toEqual({
    blocked: true,
    origin: "http://127.0.0.1:4318",
    referrer: "",
    storage: null,
    cookie: false,
    controlled: false,
    params: ["id", "sitekey", "size"],
  });
  expect(await page.evaluate(() => "turnstile" in window)).toBe(false);
});

for (const phase of ["options", "verify"] as const) {
  test(`new synced setup resumes register/${phase} after clearance expires`, async ({
    page,
  }, info) => {
    await stubTurnstileWidget(page);
    await page.goto("/");
    const { cdp, authenticatorId } = await passkey(page);
    let denied = 0;
    let committed = 0;
    let firstBody: string | null = null;
    const previousPath = phase === "verify" ? "auth/register/options" : "turnstile/status";
    let clearanceExpired = false;
    await page.route(`**/api/${previousPath}`, async (route) => {
      const headers = { ...route.request().headers(), "cf-connecting-ip": `test-${info.testId}` };
      const response = await route.fetch({ headers });
      if (response.ok() && !clearanceExpired) {
        clearanceExpired = true;
        await page.context().clearCookies({ name: "veylo_human" });
      }
      await route.fulfill({ response });
    });
    await page.route(`**/api/auth/register/${phase}`, async (route) => {
      const request = route.request();
      const headers = { ...request.headers(), "cf-connecting-ip": `test-${info.testId}` };
      if (!denied) firstBody = request.postData();
      else if (phase === "verify") expect(request.postData() === firstBody).toBe(true);
      const response = await route.fetch({ headers });
      if (response.status() === 403) {
        denied++;
        expect(await response.json()).toMatchObject({ error: "TURNSTILE_REQUIRED" });
      } else if (response.ok()) {
        committed++;
      }
      await route.fulfill({ response });
    });
    await page.getByRole("button", { name: "新しく始める", exact: true }).click();
    await page.getByRole("button", { name: "複数の端末で使う", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "復旧キーを保管してください" });
    const submit = dialog.getByRole("button", { name: "保管したのでパスキーを設定" });
    const widget = dialog.frameLocator("iframe");
    const confirm = widget.getByRole("button", { name: "安全確認を完了（テスト）" });
    await expect(confirm).toBeVisible();
    await expect(submit).toBeDisabled();
    const key = await dialog.getByTestId("recovery-key").innerText();
    const label = dialog.getByLabel("アカウント表示名（任意）");
    await label.fill("テストPC");
    await confirm.click();
    await expect(submit).toBeEnabled();
    await submit.click();
    await expect(confirm).toBeVisible();
    await expect(submit).toBeDisabled();
    await expect(page.getByRole("dialog")).toHaveCount(1);
    if (phase === "options") {
      await dialog.getByRole("button", { name: "安全確認を中止", exact: true }).click();
      await expect(dialog.getByRole("button", { name: "安全確認を再試行" })).toBeEnabled();
      await expect(submit).toBeDisabled();
      await expect(label).toHaveValue("テストPC");
      const { credentials } = await cdp.send("WebAuthn.getCredentials", { authenticatorId });
      expect(credentials).toHaveLength(0);
      await dialog.getByRole("button", { name: "安全確認を再試行" }).click();
      await confirm.click();
      await expect(submit).toBeEnabled();
      await submit.click();
    } else {
      for (const failure of [
        "安全確認を中止",
        "安全確認を失敗（テスト）",
        "安全確認を期限切れ（テスト）",
      ]) {
        await (failure === "安全確認を中止" ? dialog : widget)
          .getByRole("button", { name: failure, exact: true })
          .click();
        await expect(submit).toBeDisabled();
        await expect(label).toHaveValue("テストPC");
        expect((await dialog.getByTestId("recovery-key").innerText()) === key).toBe(true);
        const { credentials } = await cdp.send("WebAuthn.getCredentials", { authenticatorId });
        expect(credentials).toHaveLength(1);
        await dialog.getByRole("button", { name: "安全確認を再試行" }).click();
        await expect(confirm).toBeVisible();
      }
      await confirm.click();
    }
    await expect(page.getByLabel("ページタイトル")).toHaveValue("使い方");
    expect(denied).toBe(1);
    expect(committed).toBe(1);
    const { credentials } = await cdp.send("WebAuthn.getCredentials", { authenticatorId });
    expect(credentials).toHaveLength(1);
    const session = v.parse(sessionSchema, (await api(page, "/me")).body);
    const bundle = v.parse(keyResponseSchema, (await api(page, "/keys")).body).bundle;
    expect(session.userId).toBe(bundle.id);
    const passkeys = v.parse(accountPasskeysSchema, (await api(page, "/auth/passkeys")).body);
    expect(passkeys).toHaveLength(1);
  });
}

test("a single verified assertion opens a synced vault and never sends PRF output", async ({
  page,
}) => {
  await page.goto("/");
  await human(page);
  await passkey(page, true);
  const recovery = await syncedSetup(page);
  await expect(page.getByLabel("ページタイトル")).toHaveValue("使い方");
  const response = v.parse(keyResponseSchema, (await api(page, "/keys")).body);
  expect(response.bundle.kdf).toBeNull();
  expect(response.bundle.passkeyAccess?.credentials).toHaveLength(1);
  expect(await unlock(response.bundle, recovery)).toBeInstanceOf(Map);

  let activityCount = 0;
  page.on("request", (request) => {
    if (request.url().endsWith("/api/session/activity")) activityCount++;
  });
  const activity = page.waitForResponse("**/api/session/activity");
  await page.getByLabel("ページタイトル").click();
  expect((await activity).status()).toBe(200);
  await page.keyboard.press("ArrowLeft");
  await page.getByRole("button", { name: "ロック", exact: true }).click();
  const sessionCookie = async () =>
    (await page.context().cookies()).find((cookie) => cookie.name === "veylo_session");
  const original = await sessionCookie();
  expect(original).toMatchObject({ httpOnly: true, sameSite: "Strict", path: "/" });
  let assertions = 0;
  let loginCalls = 0;
  await page.route("**/api/auth/login/**", async (route) => {
    loginCalls++;
    await route.continue();
  });
  await page.route("**/api/auth/reauth/verify", async (route) => {
    assertions++;
    const payload = v.parse(recordSchema, route.request().postDataJSON());
    const body = v.parse(recordSchema, payload.response);
    expect(body.clientExtensionResults).toEqual({});
    expect(Object.keys(body).toSorted()).toEqual([
      "clientExtensionResults",
      "id",
      "rawId",
      "response",
      "type",
    ]);
    const proof = v.parse(recordSchema, payload.deviceProof);
    expect(Object.keys(proof).toSorted()).toEqual([
      "deviceId",
      "encryptPublicKey",
      "signPublicKey",
      "signature",
    ]);
    await route.continue();
  });
  await page.getByRole("button", { name: "パスキーで開く", exact: true }).click();
  await expect(page.getByLabel("ページタイトル")).toHaveValue("使い方");
  expect(activityCount).toBe(1);
  expect(assertions).toBe(1);
  const rotated = await sessionCookie();
  expect(Boolean(rotated && original && rotated.value !== original.value)).toBe(true);
  const stale = await page.request.get("/api/me", {
    headers: { Cookie: `veylo_session=${original?.value}` },
  });
  expect(stale.status()).toBe(401);
  expect((await api(page, "/me")).status).toBe(200);
  expect(loginCalls).toBe(0);

  await page.getByRole("button", { name: "ロック", exact: true }).click();
  await page.context().setOffline(true);
  await expect(page.getByText(/オフラインで開きます/)).toBeVisible();
  await page.getByText("別の方法を使用", { exact: true }).click();
  await page.getByRole("button", { name: "アクセスを回復する" }).click();
  await page.getByLabel("復旧キー", { exact: true }).fill(recovery);
  await page.getByRole("button", { name: "保管庫を解除", exact: true }).click();
  await expect(page.getByLabel("ページタイトル")).toHaveValue("使い方");
});

test("an authenticator without PRF enables synced vault via device key grant", async ({ page }) => {
  await page.goto("/");
  await human(page);
  await passkey(page);
  await syncedSetup(page);
  await expect(page.getByLabel("ページタイトル")).toHaveValue("使い方");
  const response = v.parse(keyResponseSchema, (await api(page, "/keys")).body);
  expect(response.bundle.kdf).toBeNull();
  expect(response.bundle.passkeyAccess?.credentials).toEqual([]);
  expect(v.parse(sessionSchema, (await api(page, "/me")).body)).toMatchObject({
    approved: true,
    hasGrant: true,
    hasRecoveryKey: true,
  });
  await page.getByRole("button", { name: "ロック", exact: true }).click();
  await page.getByRole("button", { name: "パスキーで開く", exact: true }).click();
  await expect(page.getByLabel("ページタイトル")).toHaveValue("使い方");
});

test("ending sessions keeps this browser approved for reopening a synced vault", async ({
  page,
}) => {
  await page.goto("/");
  await human(page);
  await passkey(page, true);
  await syncedSetup(page);
  await expect(page.getByLabel("ページタイトル")).toHaveValue("使い方");
  await expect(page.locator('[data-testid="sync-status-button"]')).toHaveAccessibleName("同期済み");
  const originalSession = v.parse(sessionSchema, (await api(page, "/me")).body);
  expect(originalSession.approved).toBe(true);

  for (const action of ["クラウド同期を停止", "全端末の同期を停止"]) {
    await settings(page);
    if (action === "全端末の同期を停止") {
      await page.getByText("全端末のセッション", { exact: true }).click();
    }
    await page.getByRole("button", { name: action, exact: true }).click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    expect((await api(page, "/me")).status).toBe(401);
    await page.reload();
    await human(page);
    await page.getByRole("button", { name: "パスキーで開く", exact: true }).click();
    await expect(page.getByLabel("ページタイトル")).toHaveValue("使い方");
    expect((await api(page, "/me")).body).toEqual(originalSession);
  }
});

test("choosing a different account's passkey keeps this browser's approval", async ({
  page,
  browser,
}) => {
  const other = await newClientContext(browser);
  const otherPage = await other.newPage();
  await otherPage.goto("/");
  await human(otherPage);
  const foreign = await passkey(otherPage, true);
  await syncedSetup(otherPage);
  await expect(otherPage.getByLabel("ページタイトル")).toHaveValue("使い方");
  const {
    credentials: [credential],
  } = await foreign.cdp.send("WebAuthn.getCredentials", {
    authenticatorId: foreign.authenticatorId,
  });
  await other.close();

  await page.goto("/");
  await human(page);
  const local = await passkey(page, true);
  await syncedSetup(page);
  await expect(page.getByLabel("ページタイトル")).toHaveValue("使い方");
  const originalSession = v.parse(sessionSchema, (await api(page, "/me")).body);
  await settings(page);
  await page.getByRole("button", { name: "クラウド同期を停止", exact: true }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await page.reload();
  await human(page);
  await local.cdp.send("WebAuthn.addCredential", {
    authenticatorId: local.authenticatorId,
    credential,
  });
  await page.evaluate((id) => {
    const get = navigator.credentials.get.bind(navigator.credentials);
    navigator.credentials.get = (options) =>
      get({
        ...options,
        publicKey: options?.publicKey && {
          ...options.publicKey,
          allowCredentials: [{ type: "public-key", id: Uint8Array.fromBase64(id) }],
        },
      });
  }, credential.credentialId);
  await page.getByRole("button", { name: "パスキーで開く", exact: true }).click();
  await expect(page.getByRole("alert")).toContainText("別のアカウント");
  expect((await api(page, "/me")).status).toBe(401);

  await page.reload();
  await human(page);
  await local.cdp.send("WebAuthn.removeCredential", {
    authenticatorId: local.authenticatorId,
    credentialId: credential.credentialId,
  });
  await page.getByRole("button", { name: "パスキーで開く", exact: true }).click();
  await expect(page.getByLabel("ページタイトル")).toHaveValue("使い方");
  expect((await api(page, "/me")).body).toEqual(originalSession);
});

async function readLocalBundle(page: Page) {
  const raw = await page.evaluate(
    () =>
      new Promise<unknown>((resolve, reject) => {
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
          const req = open.result.transaction("meta").objectStore("meta").get("bundle");
          req.addEventListener("error", () => reject(req.error));
          req.onsuccess = () => {
            open.result.close();
            const entry: unknown = req.result;
            resolve(
              entry && typeof entry === "object" && "value" in entry ? entry.value : undefined,
            );
          };
        };
      }),
  );
  return v.parse(keyBundleSchema, raw);
}

test("enabling sync migrates local password vaults to VAK and refuses password downgrade", async ({
  page,
}) => {
  const recovery = await createVault(page);
  const legacyBundle = await readLocalBundle(page);
  await human(page);
  await passkey(page, true);
  await settings(page);
  await expect(page.getByRole("button", { name: "従来の方式で同期", exact: true })).toHaveCount(0);
  await page.getByLabel("復旧キー", { exact: true }).fill(recovery);
  await page.getByRole("button", { name: "パスキーを設定して同期", exact: true }).click();
  await expect(
    page.getByRole("status").filter({ hasText: "パスキーを登録しました" }),
  ).toBeVisible();
  await expect(page.getByText("パスキーを管理", { exact: true })).toBeVisible();

  const migrated = v.parse(keyResponseSchema, (await api(page, "/keys")).body);
  expect(migrated.bundle.kdf).toBeNull();
  expect(migrated.bundle.passkeyAccess?.credentials).toHaveLength(1);
  expect(migrated.bundle.vaults[0].recovery).toEqual(legacyBundle.vaults[0].recovery);
  expect(migrated.bundle.passkeyAccess?.credentials).not.toEqual(
    legacyBundle.passkeyAccess?.credentials,
  );
  await expect(unlock(migrated.bundle, "A".repeat(43))).rejects.toThrow();
  expect(
    (
      await api(page, "/keys", {
        bundle: {
          ...legacyBundle,
          kdf: {
            name: "argon2id",
            salt: "AAAAAAAAAAAAAAAAAAAAAA",
            memory: 65536,
            iterations: 3,
            parallelism: 1,
          },
          passkeyAccess: undefined,
        },
        baseVersion: migrated.version,
      })
    ).status,
  ).toBe(400);
  await page.getByRole("button", { name: "閉じる", exact: true }).click();
  await page.getByRole("button", { name: "ロック", exact: true }).click();
  await page.getByRole("button", { name: "パスキーで開く", exact: true }).click();
  await expect(page.getByLabel("ページタイトル")).toHaveValue("使い方");
});

test("a new browser identity waits for mutual approval and unlocks with its passkey", async ({
  page,
  browser,
}) => {
  await page.goto("/");
  await human(page);
  const firstAuth = await passkey(page, true);
  await syncedSetup(page);
  await expect(page.getByLabel("ページタイトル")).toHaveValue("使い方");

  const { credentials } = await firstAuth.cdp.send("WebAuthn.getCredentials", {
    authenticatorId: firstAuth.authenticatorId,
  });
  const second = await newClientContext(browser);
  const secondPage = await second.newPage();
  await secondPage.goto("/");
  await human(secondPage);
  const secondAuth = await passkey(secondPage, true);
  for (const credential of credentials) {
    await secondAuth.cdp.send("WebAuthn.addCredential", {
      authenticatorId: secondAuth.authenticatorId,
      credential,
    });
  }

  const assertion = secondPage.waitForResponse((response) =>
    response.url().endsWith("/api/auth/login/verify"),
  );
  await secondPage.getByRole("button", { name: "パスキーで開く", exact: true }).click();
  expect((await assertion).status()).toBe(200);
  await expect(secondPage.getByRole("heading", { name: "この端末を承認する" })).toBeVisible();
  expect((await api(secondPage, "/keys")).status).toBe(403);
  expect((await api(secondPage, "/sync?cursor=0")).status).toBe(403);
  const approvalLink = await copyDeviceApprovalLink(secondPage);

  const updated = await secondAuth.cdp.send("WebAuthn.getCredentials", {
    authenticatorId: secondAuth.authenticatorId,
  });
  await firstAuth.cdp.send("WebAuthn.clearCredentials", {
    authenticatorId: firstAuth.authenticatorId,
  });
  for (const credential of updated.credentials) {
    await firstAuth.cdp.send("WebAuthn.addCredential", {
      authenticatorId: firstAuth.authenticatorId,
      credential,
    });
  }
  const confirmation = await approveDeviceFromLink(page, approvalLink);
  await expect(secondPage.getByLabel("ページタイトル")).toHaveCount(0);
  const approved = await firstAuth.cdp.send("WebAuthn.getCredentials", {
    authenticatorId: firstAuth.authenticatorId,
  });
  await secondAuth.cdp.send("WebAuthn.clearCredentials", {
    authenticatorId: secondAuth.authenticatorId,
  });
  for (const credential of approved.credentials) {
    await secondAuth.cdp.send("WebAuthn.addCredential", {
      authenticatorId: secondAuth.authenticatorId,
      credential,
    });
  }
  await confirmDeviceApproval(secondPage, confirmation);
  await expect(secondPage.getByLabel("ページタイトル")).toHaveValue("使い方");
  await second.close();
});

test("a valid login with missing grant and missing PRF stays locked and offers recovery", async ({
  page,
}) => {
  await page.goto("/");
  await human(page);
  await passkey(page, true);
  const recovery = await syncedSetup(page);
  await expect(page.getByLabel("ページタイトル")).toHaveValue("使い方");
  await page.getByRole("button", { name: "ロック", exact: true }).click();
  await page.route(
    "**/api/devices/grant/claim",
    (route) => route.fulfill({ status: 404, json: { error: "GRANT_NOT_FOUND" } }),
    { times: 1 },
  );
  await page.evaluate(() => {
    Object.defineProperty(PublicKeyCredential.prototype, "getClientExtensionResults", {
      value: () => ({}),
    });
  });
  await page.getByRole("button", { name: "パスキーで開く", exact: true }).click();
  await expect(page.getByRole("alert")).toContainText("復旧キーで保管庫を開いてください");
  expect((await api(page, "/me")).status).toBe(200);
  await expect(page.getByLabel("ページタイトル")).toBeHidden();
  await expect(page.getByLabel("マスターパスワード", { exact: true })).toBeHidden();
  await page.getByText("別の方法を使用", { exact: true }).click();
  await page.getByRole("button", { name: "アクセスを回復する" }).click();
  await page.getByLabel("復旧キー", { exact: true }).fill(recovery);
  await page.getByRole("button", { name: "保管庫を解除", exact: true }).click();
  await expect(page.getByLabel("ページタイトル")).toHaveValue("使い方");
});

test("a spare PRF passkey opens the same vault after the original is revoked", async ({ page }) => {
  await page.goto("/");
  await human(page);
  const original = await passkey(page, true);
  await syncedSetup(page);
  await expect(page.getByLabel("ページタイトル")).toHaveValue("使い方");
  const before = v.parse(keyResponseSchema, (await api(page, "/keys")).body);
  const removedId = before.bundle.passkeyAccess?.credentials[0]?.id;
  expect(removedId).toBeTruthy();
  await page.route(
    "**/api/auth/passkeys/options",
    async (route) => {
      await original.cdp.send("WebAuthn.removeVirtualAuthenticator", {
        authenticatorId: original.authenticatorId,
      });
      await passkey(page, true);
      await route.continue();
    },
    { times: 1 },
  );
  await settings(page);
  await page.getByText("パスキーを管理", { exact: true }).click();
  await page.getByRole("button", { name: "予備のパスキーを登録" }).click();
  await expect(page.getByText("予備のパスキーを登録しました", { exact: true })).toBeVisible();
  const added = v.parse(keyResponseSchema, (await api(page, "/keys")).body);
  expect(added.bundle.passkeyAccess?.credentials).toHaveLength(2);
  await page.getByRole("button", { name: "登録済みパスキーを表示" }).click();
  const row = page.getByRole("listitem").filter({ hasText: removedId?.slice(-8) });
  await row.getByRole("button", { name: "パスキーを失効" }).click();
  // Revocation reauthenticated with the spare, so the replacement is bound to that passkey.
  await expect(page.getByRole("button", { name: "パスキーで開く", exact: true })).toBeVisible();
  expect((await api(page, "/me")).status).toBe(200);
  await page.getByRole("button", { name: "パスキーで開く", exact: true }).click();
  await expect(page.getByLabel("ページタイトル")).toHaveValue("使い方");
  const after = v.parse(keyResponseSchema, (await api(page, "/keys")).body);
  expect(after.bundle.passkeyAccess?.credentials.map(({ id }) => id)).toEqual(
    added.bundle.passkeyAccess?.credentials
      .filter(({ id }) => id !== removedId)
      .map(({ id }) => id),
  );
});

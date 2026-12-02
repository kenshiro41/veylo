import { test, expect, type Page } from "@playwright/test";
import {
  api,
  chooseLocalVault,
  human,
  passkey,
  register,
  registerFixtureHooks,
} from "../fixtures/browser/veylo.fixture";

registerFixtureHooks();

async function createVaultWithoutReset(page: Page) {
  await chooseLocalVault(page);
  const recoveryKey = await page.getByTestId("recovery-key").innerText();
  await page.getByRole("button", { name: "保管したのでパスキーを設定", exact: true }).click();
  await expect(page.getByLabel("ページタイトル")).toHaveValue("使い方");
  await expect(page.locator(".bn-editor")).toBeVisible();
  return recoveryKey;
}

async function getActiveAccountId(page: Page): Promise<string> {
  const id = await page.evaluate(() => {
    const raw = localStorage.getItem("veylo-accounts-v1");
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || !("activeAccountId" in parsed)) return null;
    return typeof parsed.activeAccountId === "string" ? parsed.activeAccountId : null;
  });
  if (!id) throw new Error("Missing activeAccountId");
  return id;
}

async function dumpAccountItems(page: Page, accountId: string): Promise<string> {
  return page.evaluate(
    (name) =>
      new Promise<string>((resolve, reject) => {
        const open = indexedDB.open(name);
        open.addEventListener("error", () => reject(open.error));
        open.onsuccess = () => {
          const tx = open.result.transaction(["items", "queue", "meta"]);
          const out: unknown[] = [];
          for (const store of ["items", "queue", "meta"]) {
            const req = tx.objectStore(store).getAll();
            req.onsuccess = () => out.push(req.result);
          }
          tx.oncomplete = () => {
            open.result.close();
            resolve(JSON.stringify(out));
          };
        };
      }),
    `veylo-account-${accountId}`,
  );
}

async function clickLogoutFromWorkspace(page: Page) {
  await page.getByRole("button", { name: "設定とセキュリティ", exact: true }).click();
  await page.getByRole("tab", { name: "アカウントと端末", exact: true }).click();
  await page
    .getByRole("button", { name: "ログアウト（別アカウントへ切り替え）", exact: true })
    .click();
  await expect(
    page.getByRole("heading", { name: "Veylo を使い始める", exact: true }),
  ).toBeVisible();
}

test("switches accounts A -> logout -> B -> logout -> A in one browser with separate IndexedDBs and preserved A state", async ({
  page,
  context,
}) => {
  // 1. Account A registration & sync with PRF passkey
  await page.goto("/");
  const auth = await passkey(page, true);
  const recA = await createVaultWithoutReset(page);
  await human(page);
  await register(page, recA);
  const idA = await getActiveAccountId(page);

  await page.getByLabel("ページタイトル").fill("アカウントAの秘密メモ");
  await expect(page.locator('[data-testid="sync-status-button"]')).toHaveAccessibleName("同期済み");

  // Preserve an offline edit & revision history on A right before logout
  await context.setOffline(true);
  await page.getByLabel("ページタイトル").fill("アカウントAのオフライン編集");
  await expect(page.locator('[data-testid="sync-status-button"]')).toHaveAccessibleName(
    "オフライン",
  );
  await expect
    .poll(async () => {
      const dumped: unknown = JSON.parse(await dumpAccountItems(page, idA));
      return Array.isArray(dumped) && Array.isArray(dumped[1]) ? dumped[1].length : 0;
    })
    .toBeGreaterThan(0);
  await context.setOffline(false);

  await clickLogoutFromWorkspace(page);
  expect((await api(page, "/me")).status).toBe(401);

  const { credentials } = await auth.cdp.send("WebAuthn.getCredentials", {
    authenticatorId: auth.authenticatorId,
  });
  const credA = credentials[0];
  for (const cred of credentials) {
    await auth.cdp.send("WebAuthn.removeCredential", {
      authenticatorId: auth.authenticatorId,
      credentialId: cred.credentialId,
    });
  }

  // 2. Account B registration & sync in the same browser profile
  const recB = await createVaultWithoutReset(page);
  await human(page);
  await register(page, recB);
  const idB = await getActiveAccountId(page);
  expect(idB).not.toBe(idA);

  await page.getByLabel("ページタイトル").fill("アカウントBの極秘ノート");
  await expect(page.locator('[data-testid="sync-status-button"]')).toHaveAccessibleName("同期済み");
  await expect(page.getByRole("navigation", { name: "ページ一覧" })).not.toContainText(
    "アカウントA",
  );

  const dumpA = await dumpAccountItems(page, idA);
  const dumpB = await dumpAccountItems(page, idB);
  expect(dumpA).not.toContain("アカウントA");
  expect(dumpB).not.toContain("アカウントB");
  expect(dumpB).not.toBe(dumpA);

  await clickLogoutFromWorkspace(page);
  const { credentials: credsAfterB } = await auth.cdp.send("WebAuthn.getCredentials", {
    authenticatorId: auth.authenticatorId,
  });
  for (const cred of credsAfterB) {
    await auth.cdp.send("WebAuthn.removeCredential", {
      authenticatorId: auth.authenticatorId,
      credentialId: cred.credentialId,
    });
  }
  await auth.cdp.send("WebAuthn.addCredential", {
    authenticatorId: auth.authenticatorId,
    credential: credA,
  });

  // 3. Log back into Account A -> reuses approved device and unlocks A's preserved data + syncs offline edit
  await human(page);
  await page.getByRole("button", { name: "既存アカウントでログイン", exact: true }).click();
  await expect(page.getByLabel("ページタイトル")).toHaveValue("アカウントAのオフライン編集");
  await expect(page.locator('[data-testid="sync-status-button"]')).toHaveAccessibleName("同期済み");
  await expect(page.getByRole("navigation", { name: "ページ一覧" })).not.toContainText(
    "アカウントB",
  );
  expect(await getActiveAccountId(page)).toBe(idA);

  // 4. Delete A's local data explicitly -> returns to setup and preserves B's separate IndexedDB
  await page.getByRole("button", { name: "設定とセキュリティ", exact: true }).click();
  await page.getByRole("tab", { name: "データとバックアップ", exact: true }).click();
  await page.getByRole("button", { name: "この端末のデータを削除", exact: true }).click();
  await page.getByRole("button", { name: "削除を確定", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "Veylo を使い始める", exact: true }),
  ).toBeVisible();
  const remainingDbs = await page.evaluate(() => indexedDB.databases());
  expect(remainingDbs.some((d) => d.name === `veylo-account-${idA}`)).toBe(false);
  expect(remainingDbs.some((d) => d.name === `veylo-account-${idB}`)).toBe(true);
});

import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { passkey } from "@/application/account/passkey-mock";
import { routeFetch } from "../../../../tests/fixtures/http";
vi.mock("@simplewebauthn/browser", async () => {
  const mock = await import("@/application/account/passkey-mock");
  return {
    startRegistration: mock.passkey.registration,
    startAuthentication: mock.passkey.authentication,
  };
});
import { openAccountStore, openVault, save, useVault } from "@/application/vault.client";
import { registerFixtureHooks, container, initial, mount } from "@/ui/ui.fixture";
import { createItem } from "@veylo/core";
import { encryptItem, generateRecoveryKey, setupSyncedVault } from "@veylo/crypto";
import { registerAccount } from "@veylo/storage";
import { VirtualPasskeyAuthenticator } from "../../../../tests/fixtures/local-passkey";
import { requireValue } from "../../../../tests/fixtures/required";
import { testSession } from "../../../../tests/fixtures/session";
registerFixtureHooks();
it("opens and closes backup restoration from the gate", async () => {
  mount();
  const heading = page.getByRole("heading", { name: "Veylo を使い始める", exact: true });
  await expect.element(heading).toBeVisible();
  await page.getByText("別の方法を使用", { exact: true }).click();
  await page.getByRole("button", { name: "暗号化バックアップから復元", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "暗号化バックアップから復元" });
  await expect.element(dialog).toBeVisible();
  await expect.element(dialog.getByRole("button", { name: "検証して復元" })).toBeVisible();
  await dialog.getByRole("button", { name: "閉じる", exact: true }).click();
  await expect.element(dialog).not.toBeInTheDocument();
  await expect.element(heading).toBeVisible();
});
it("updates gate actions when browser connectivity changes", async () => {
  const online = vi.spyOn(navigator, "onLine", "get").mockReturnValue(true);
  mount();
  const login = page.getByRole("button", { name: "パスキーで開く", exact: true });
  await expect.element(login).toBeEnabled();
  online.mockReturnValue(false);
  window.dispatchEvent(new Event("offline"));
  await expect.element(login).toBeDisabled();
  await page.getByRole("button", { name: "新しく始める", exact: true }).click();
  const sync = page.getByRole("button", { name: "複数の端末で使う", exact: true });
  const local = page.getByRole("button", { name: "この端末だけで使う", exact: true });
  await expect.element(sync).toBeDisabled();
  await expect.element(local).toBeEnabled();
  online.mockReturnValue(true);
  window.dispatchEvent(new Event("online"));
  await expect.element(sync).toBeEnabled();
  await expect.element(local).toBeEnabled();
});
it("discards the setup and recovery key when another tab starts logout", async () => {
  mount();
  await page.getByRole("button", { name: "新しく始める", exact: true }).click();
  await page.getByRole("button", { name: "この端末だけで使う", exact: true }).click();
  const key = requireValue(document.querySelector('[data-testid="recovery-key"]')).textContent;
  useVault.setState({ pendingLogout: true });
  await expect.element(page.getByRole("button", { name: "ログアウトを再試行" })).toBeVisible();
  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();

  useVault.setState({ pendingLogout: false });
  await expect.element(page.getByRole("heading", { name: "Veylo を使い始める" })).toBeVisible();
  expect(document.body.textContent).not.toContain(key);
});
it("creates a local passkey-first vault, retries after cancel, and clears secrets when locking", async () => {
  const authenticator = new VirtualPasskeyAuthenticator();
  passkey.registration
    .mockRejectedValueOnce(new DOMException("User cancelled", "NotAllowedError"))
    .mockImplementation(authenticator.registerInput);
  passkey.authentication.mockImplementation(authenticator.authenticateInput);
  mount();
  await expect
    .element(page.getByRole("heading", { name: "Veylo を使い始める", exact: true }))
    .toBeVisible();
  await page.getByRole("button", { name: "テーマ切り替え", exact: true }).click();
  expect(localStorage.getItem("veylo-theme")).toBe("dark");
  await page.getByRole("button", { name: "新しく始める", exact: true }).click();
  await page.getByRole("button", { name: "この端末だけで使う", exact: true }).click();
  await expect.element(page.getByRole("dialog")).toMatchTextContent(/復旧キーを保管してください/);
  const key = requireValue(document.querySelector('[data-testid="recovery-key"]')).textContent;
  expect(key).toMatch(/^[A-Za-z0-9_-]{43}$/);
  await page.getByLabelText("アカウント表示名（任意）").fill("テストPC");
  await page.getByRole("button", { name: "保管したのでパスキーを設定", exact: true }).click();
  await expect.element(page.getByRole("alert")).toMatchTextContent(/パスキーの確認が完了しません/);
  await page.getByRole("button", { name: "エラーを閉じる", exact: true }).click();
  await page.getByRole("button", { name: "保管したのでパスキーを設定", exact: true }).click();
  await expect.element(page.getByLabelText("ページタイトル")).toHaveValue("使い方");
  await page.getByRole("button", { name: "ロック", exact: true }).click();
  const lockedHeading = page.getByRole("heading", { name: "保管庫のロックを解除", exact: true });
  await expect.element(lockedHeading).toBeVisible();
  await expect.element(lockedHeading).toHaveFocus();
  expect(document.body.textContent).not.toContain(key);
  expect(document.querySelector(".bn-editor")).toBeNull();
});
it("downloads authenticated cloud pages immediately after unlocking an empty local vault", async () => {
  const store = await openAccountStore(initial.bundle.id);
  registerAccount(initial.bundle.id, "cloud", true);
  await store.meta.put({ key: "bundle", value: initial.bundle });
  const item = { ...createItem(), title: "Remote page after unlock" };
  const vault = initial.bundle.vaults[0];
  const encrypted = await encryptItem(
    requireValue(initial.keys.get(vault.id)),
    vault.id,
    1,
    item.id,
    item,
  );
  const event = { item: encrypted, mutationId: encrypted.revisionId, cursor: 1, version: 1 };
  vi.stubGlobal(
    "WebSocket",
    class {
      addEventListener() {}
      close() {}
    },
  );
  vi.stubGlobal("fetch", createSyncedEventFetch(initial.bundle, event));
  mount();
  await expect.poll(() => useVault.getState().syncStatus).toBe("保管庫を解除して同期してください");
  expect(await store.items.count()).toBe(0);
  await page.getByText("別の方法を使用", { exact: true }).click();
  await page.getByRole("button", { name: "アクセスを回復する", exact: true }).click();
  await page.getByLabelText("復旧キー", { exact: true }).fill(initial.recoveryKey);
  await page.getByRole("button", { name: "保管庫を解除", exact: true }).click();
  await expect.poll(() => useVault.getState().items[0]?.title, { timeout: 5000 }).toBe(item.title);
  await expect.element(page.getByLabelText("ページタイトル")).toHaveValue(item.title);
  expect((await store.items.get(item.id))?.item).toEqual(encrypted);
});
it("renders untrusted page fields and rich text without executing HTML or unsafe links", async () => {
  const attack = '<img src=x onerror="alert(1)"><svg onload="alert(2)"></svg>';
  const alert = vi.spyOn(window, "alert").mockImplementation(() => {});
  const open = vi.spyOn(window, "open").mockImplementation(() => null);
  const store = await openAccountStore(initial.bundle.id);
  registerAccount(initial.bundle.id, "local", true);
  await store.meta.put({ key: "bundle", value: initial.bundle });
  await openVault(initial.recoveryKey);
  const item = {
    ...createItem(),
    title: attack,
    icon: "<svg/onload=1>",
    tags: ['<img src=x onerror="alert(7)">'],
    blocks: [
      { type: "paragraph", content: attack },
      ...[
        "javascript:alert(3)",
        "JaVaScRiPt:alert(4)",
        "java\nscript:alert(5)",
        "data:text/html,<script>alert(6)</script>",
      ].map((href, index) => ({
        type: "paragraph",
        content: [{ type: "link", href, content: `unsafe link ${index}` }],
      })),
      {
        type: "paragraph",
        content: [{ type: "link", href: "https://example.com/", content: "safe link" }],
      },
    ],
  };
  await save(item);
  mount();
  await page.getByRole("navigation", { name: "ページ一覧" }).getByTestId("page-link").click();
  await expect.element(page.getByLabelText("ページタイトル")).toHaveValue(attack);
  await expect.poll(() => container.querySelector(".bn-editor")?.textContent).toContain(attack);
  expect(container.querySelector("[onerror], [onload], script")).toBeNull();
  for (let index = 0; index < 4; index++) {
    const link = page.getByRole("link", { name: `unsafe link ${index}`, exact: true });
    await expect.element(link).toHaveAttribute("href", "");
    await link.click();
  }
  await expect
    .element(page.getByRole("link", { name: "safe link", exact: true }))
    .toHaveAttribute("href", "https://example.com/");
  expect(alert).not.toHaveBeenCalled();
  expect(open.mock.calls.every(([url]) => url === location.href)).toBe(true);
});
it("opens a signed-in vault by reauth and only reconnects on a separate explicit action", async () => {
  const created = await setupSyncedVault(generateRecoveryKey());
  created.vakBytes.fill(0);
  created.keys.clear();
  const store = await openAccountStore(created.bundle.id);
  registerAccount(created.bundle.id, "cloud", true);
  await store.meta.put({ key: "bundle", value: created.bundle });
  const session = { ...testSession(true), userId: created.bundle.id };
  const options = { deviceId: session.deviceId, challenge: "dGVzdA", rpId: location.hostname };
  passkey.authentication.mockRejectedValue(new DOMException("User cancelled", "NotAllowedError"));
  const fetchRequest = createSessionKeysOptionsFetch(session, created.bundle, options);
  vi.stubGlobal("fetch", fetchRequest);
  mount();
  const unlockHeading = page.getByRole("heading", { name: "保管庫のロックを解除", exact: true });
  const unlockButton = page.getByRole("button", { name: "パスキーで開く", exact: true });
  await expect.element(unlockHeading).toBeVisible();
  await expect.element(unlockButton).toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "ログアウトして別のアカウントへ", exact: true }))
    .toBeVisible();
  expect(document.activeElement).toBe(document.body);
  await unlockButton.click();
  await expect.element(page.getByRole("alert")).toMatchTextContent(/パスキーの確認が完了しません/);
  expect(fetchRequest.mock.calls.map(([path]) => path)).toContain("/api/auth/reauth/options");
  expect(fetchRequest.mock.calls.map(([path]) => path)).not.toContain("/api/auth/login/options");
  expect(useVault.getState().session?.userId).toBe(created.bundle.id);
  await page.getByRole("button", { name: "エラーを閉じる", exact: true }).click();
  useVault.setState({ session: null });
  await expect
    .element(page.getByRole("heading", { name: "保管庫にログイン", exact: true }))
    .toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "パスキーで開く", exact: true }))
    .toBeVisible();
  await expect.element(page.getByText(/クラウド同期は停止中です/)).toBeVisible();
  await unlockButton.click();
  await expect.element(page.getByRole("alert")).toMatchTextContent(/パスキーの確認が完了しません/);
  const login = fetchRequest.mock.calls.find(([path]) => path === "/api/auth/login/options");
  const body: unknown = await new Response(login?.[1]?.body).json();
  expect(body).toMatchObject({
    expectedUserId: created.bundle.id,
  });
  expect(passkey.authentication).toHaveBeenCalledTimes(2);
});
it("avoids unintended initial focus on saved-vault unlock screen while preserving keyboard Tab focus and step-transition focus", async () => {
  const created = await setupSyncedVault(generateRecoveryKey());
  created.vakBytes.fill(0);
  created.keys.clear();
  const store = await openAccountStore(created.bundle.id);
  registerAccount(created.bundle.id, "local", true);
  await store.meta.put({ key: "bundle", value: created.bundle });
  mount();
  const unlockHeading = page.getByRole("heading", { name: "保管庫のロックを解除", exact: true });
  const unlockButton = page.getByRole("button", { name: "パスキーで開く", exact: true });
  await expect.element(unlockHeading).toBeVisible();
  await expect.element(unlockButton).toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "別のアカウントでログイン", exact: true }))
    .toBeVisible();
  expect(document.activeElement).toBe(document.body);
  await userEvent.keyboard("{Tab}");
  await expect.element(unlockButton).toHaveFocus();
  expect(document.activeElement?.matches(":focus-visible")).toBe(true);
  await page.getByText("別の方法を使用", { exact: true }).click();
  await page.getByRole("button", { name: "アクセスを回復する", exact: true }).click();
  const recoverHeading = page.getByRole("heading", { name: "アクセスを回復する", exact: true });
  await expect.element(recoverHeading).toBeVisible();
  await expect.element(recoverHeading).toHaveFocus();
  await page.getByRole("button", { name: "戻る", exact: true }).click();
  await expect.element(unlockHeading).toHaveFocus();
});

function createSyncedEventFetch(bundle: typeof initial.bundle, event: unknown) {
  return routeFetch(
    {
      "/api/me": () =>
        Response.json({
          userId: bundle.id,
          deviceId: crypto.randomUUID(),
          approved: true,
        }),
      "/api/keys": () => Response.json({ bundle, version: 1 }),
      "/api/workspaces": () => Response.json([]),
      "/api/turnstile/status": () => Response.json({ ok: true }),
    },
    () => Response.json({ events: [event], cursor: 1, more: false }),
  );
}

function createSessionKeysOptionsFetch(session: unknown, bundle: unknown, options: unknown) {
  return routeFetch(
    {
      "/api/me": () => Response.json(session),
      "/api/keys": () => Response.json({ bundle, version: 1 }),
      "/api/auth/reauth/options": () => Response.json(options),
      "/api/auth/login/options": () => Response.json(options),
    },
    () => Response.json([]),
  );
}

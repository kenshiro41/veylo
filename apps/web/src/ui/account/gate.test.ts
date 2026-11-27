import { expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { openAccountStore, useVault } from "@/application/vault.client";
import { initial, mount, registerFixtureHooks } from "@/ui/ui.fixture";
import { requireValue } from "@veylo/shared";
import { registerAccount } from "@veylo/storage";

registerFixtureHooks();

it("renders minimal login UI without unintended initial focus and supports keyboard navigation", async () => {
  mount();
  await expect
    .element(page.getByRole("heading", { name: "Veylo を使い始める", exact: true }))
    .toBeVisible();

  // AIテンプレート風の装飾が排除され、主要な認証操作とブランド表示が揃っていること
  expect(document.querySelector(".gate-story")).toBeNull();
  expect(document.querySelector(".vault-art")).toBeNull();
  await expect
    .element(page.getByRole("button", { name: "新しく始める", exact: true }))
    .toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "既存アカウントでログイン", exact: true }))
    .toBeVisible();

  // veylo. ロゴがアプリのサンセリフフォントと調和していること
  const appFont = getComputedStyle(requireValue(document.querySelector(".app"))).fontFamily;
  const brandStyle = getComputedStyle(requireValue(document.querySelector(".brand")));
  expect(brandStyle.fontFamily).toBe(appFont);
  expect(brandStyle.fontFamily).not.toMatch(/Georgia/i);
  expect(brandStyle.fontFamily).toContain("sans-serif");
  expect(brandStyle.letterSpacing).not.toBe("-1.7px");

  // 初期表示時に意図しないフォーカスが当たらないこと
  expect(document.activeElement).toBe(document.body);

  // Tab操作で最初の操作ボタンへフォーカスが移動し :focus-visible が有効になること
  await userEvent.tab();
  const startButton = requireValue(
    page.getByRole("button", { name: "新しく始める", exact: true }).query(),
  );
  expect(document.activeElement).toBe(startButton);
  expect(startButton.matches(":focus-visible")).toBe(true);

  // ステップ遷移時は新しい見出しへフォーカスを移し、戻る操作でも見出しへ復元すること
  await userEvent.keyboard("{Enter}");
  const choiceHeading = requireValue(
    page.getByRole("heading", { name: "どこで使いますか？", exact: true }).query(),
  );
  await expect.element(choiceHeading).toBeVisible();
  expect(document.activeElement).toBe(choiceHeading);

  await page.getByRole("button", { name: "戻る", exact: true }).click();
  const initialHeading = requireValue(
    page.getByRole("heading", { name: "Veylo を使い始める", exact: true }).query(),
  );
  await expect.element(initialHeading).toBeVisible();
  expect(document.activeElement).toBe(initialHeading);
});

it("does not apply initial focus outline on the unlock screen for an existing local vault", async () => {
  const store = await openAccountStore(initial.bundle.id);
  registerAccount(initial.bundle.id, "local", true);
  await store.meta.put({ key: "bundle", value: initial.bundle });
  useVault.setState({ accountId: initial.bundle.id, hasLocalVault: true });

  mount();
  await expect
    .element(page.getByRole("heading", { name: "保管庫を開く", exact: true }))
    .toBeVisible();

  expect(document.activeElement).toBe(document.body);
  await userEvent.tab();
  const passwordInput = requireValue(
    page.getByLabelText("マスターパスワード", { exact: true }).query(),
  );
  expect(document.activeElement).toBe(passwordInput);
});

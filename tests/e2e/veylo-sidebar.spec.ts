import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { test, expect } from "@playwright/test";
import { verifyBackup } from "../../packages/crypto/src/index";
import {
  registerFixtureHooks,
  createVault,
  passkey,
  unlockPasskey,
} from "../fixtures/browser/veylo.fixture";
import legacyBackup from "../fixtures/legacy-backup.json" with { type: "json" };
import { requireValue } from "../fixtures/required";
const LEGACY_RECOVERY_KEY = "BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc";
registerFixtureHooks();
test("旧保管庫はメモだけを表示し、旧暗号文をバックアップに保持してパスキーへ移行できる", async ({
  page,
}) => {
  await page.goto("/");
  await passkey(page, true);
  await page.getByText("別の方法を使用", { exact: true }).click();
  await page.getByRole("button", { name: "暗号化バックアップから復元", exact: true }).click();
  await page
    .getByLabel("バックアップファイル")
    .setInputFiles(fileURLToPath(new URL("../fixtures/legacy-backup.json", import.meta.url)));
  await page.getByRole("dialog").getByLabel("復旧キー", { exact: true }).fill(LEGACY_RECOVERY_KEY);
  await page.getByRole("button", { name: "検証して復元", exact: true }).click();
  await expect(page.getByLabel("ページタイトル")).toHaveValue("旧メモ");
  await expect(page.getByRole("navigation", { name: "ページ一覧" })).not.toContainText(
    "旧ログイン",
  );
  await expect(page.getByRole("navigation", { name: "保管庫" })).not.toContainText("パスワード");
  await expect(page.getByLabel("サービス名")).toHaveCount(0);
  await page.getByLabel("ページタイトル").fill("更新した旧メモ");
  await page.getByRole("button", { name: "設定とセキュリティ", exact: true }).click();
  await page.getByLabel("復旧キーで確認", { exact: true }).fill(LEGACY_RECOVERY_KEY);
  const downloading = page.waitForEvent("download");
  await page.getByRole("button", { name: "バックアップを書き出す", exact: true }).click();
  const path = await (await downloading).path();
  const exported = await verifyBackup(
    JSON.parse(await readFile(path, "utf8")),
    LEGACY_RECOVERY_KEY,
  );
  expect(exported.backup.items).toHaveLength(2);
  const retiredVault = requireValue(legacyBackup.bundle.vaults.find((v) => v.kind !== "notes"));
  expect(exported.backup.items.find((i) => i.vaultId === retiredVault.id)).toEqual(
    legacyBackup.items.find((i) => i.vaultId === retiredVault.id),
  );
  await page.getByRole("button", { name: "閉じる", exact: true }).click();
  await page.getByRole("button", { name: "ロック", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "パスキーへ移行する", exact: true }),
  ).toBeVisible();
  await page.getByLabel("復旧キー", { exact: true }).fill(LEGACY_RECOVERY_KEY);
  await page.getByRole("button", { name: "パスキーを設定して開く", exact: true }).click();
  await expect(page.getByLabel("ページタイトル")).toHaveValue("更新した旧メモ");
  await page.getByRole("button", { name: "ロック", exact: true }).click();
  await unlockPasskey(page);
  await expect(page.getByLabel("ページタイトル")).toHaveValue("更新した旧メモ");
});
test("検索ボックスまでのサイドバー上部・タグ・下部操作を固定し、一覧だけをスクロールする", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 1200 });
  await createVault(page);
  const initialHeight = await page
    .locator('nav[aria-label="ページ一覧"]')
    .evaluate((element) => element.clientHeight);
  await page.setViewportSize({ width: 1440, height: 1500 });
  const expandedHeight = await page
    .locator('nav[aria-label="ページ一覧"]')
    .evaluate((element) => element.clientHeight);
  expect(expandedHeight).toBeGreaterThanOrEqual(initialHeight + 290);
  for (const height of [720, 900]) {
    await page.setViewportSize({ width: 1440, height });
    const sidebar = await page.locator('[data-testid="sidebar"]').evaluate((element) => ({
      height: element.clientHeight,
      scrollHeight: element.scrollHeight,
    }));
    expect(sidebar.scrollHeight).toBe(sidebar.height);
    if (height === 900) {
      expect(
        await page
          .locator('nav[aria-label="ページ一覧"]')
          .evaluate((element) => element.clientHeight),
      ).toBeGreaterThanOrEqual(300);
    }
  }
  await page.setViewportSize({ width: 1440, height: 1200 });
  await page.addStyleTag({
    content: '[data-testid="sidebar-scroll"]::-webkit-scrollbar{width:16px}',
  });
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: width === 1440 ? 1200 : 844 });
    if (width === 390) await page.getByRole("button", { name: "メニュー", exact: true }).click();
    const bounds = await page.evaluate(measureSidebar, '[data-testid="sidebar-scroll"]');
    expect(bounds.scrollOffsets).toEqual([0]);
    expect(bounds.before.overflow).toBe(false);
    expect(bounds.after.overflow).toBe(true);
    expect(bounds.after.gutter).toBeGreaterThan(0);
    expect(bounds.after.width).toBe(bounds.before.width);
    expect(bounds.after.x).toBe(bounds.before.x);
    expect(bounds.after.clientWidth).toBe(bounds.before.clientWidth);
    expect(bounds.restored.width).toBe(bounds.before.width);
    expect(bounds.restored.x).toBe(bounds.before.x);
    expect(bounds.fixedAfter).toEqual(bounds.fixedBefore);
    expect(bounds.scrolledY).toBe(bounds.initialY - 200);
  }
});
test("サイドバーの幅をドラッグ・キーで変更し、再読み込み後も保持する", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await createVault(page);
  const handle = page.getByRole("separator", { name: "サイドバーの幅を変更" });
  const sidebar = page.locator('[data-testid="sidebar"]');
  const width = () => sidebar.evaluate((element) => element.getBoundingClientRect().width);
  const before = requireValue(await sidebar.boundingBox());
  const rect = requireValue(await handle.boundingBox());
  expect(rect.x + rect.width / 2).toBeCloseTo(before.x + before.width, 0);
  await page.mouse.move(rect.x + rect.width / 2, rect.y + 100);
  await page.mouse.down();
  await page.mouse.move(rect.x + rect.width / 2 + 120, rect.y + 100, { steps: 12 });
  await page.mouse.up();
  await expect.poll(width).toBeCloseTo(before.width + 120, 0);
  await handle.focus();
  await handle.press("Home");
  await expect.poll(width).toBe(200);
  await handle.press("End");
  await expect.poll(width).toBeCloseTo(1440 * 0.45, 0);
  const saved = await width();
  await page.reload();
  await unlockPasskey(page);
  await expect.poll(width).toBeCloseTo(saved, 0);
  await page.setViewportSize({ width: 1024, height: 900 });
  await expect.poll(width).toBeCloseTo(Math.floor(1024 * 0.45), 0);
  await handle.click();
  await handle.press("End");
  expect(await page.evaluate(() => localStorage.getItem("veylo-sidebar-width"))).toBe(
    String(saved),
  );
  await page.setViewportSize({ width: 800, height: 900 });
  await expect(sidebar).toBeHidden();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(handle).toBeHidden();
  await page.getByRole("button", { name: "メニュー", exact: true }).click();
  await expect(sidebar).toBeVisible();
  await expect.poll(width).toBe(320);
  await page.getByRole("button", { name: "メニューを閉じる", exact: true }).click();
  await expect(sidebar).toBeHidden();
  await page.setViewportSize({ width: 1440, height: 900 });
  await expect(handle).toBeVisible();
  await expect.poll(width).toBeCloseTo(saved, 0);
  expect(await page.evaluate(() => localStorage.getItem("veylo-sidebar-width"))).toBe(
    String(saved),
  );
});

function measureSidebar(selector: string) {
  const findElement = (query = selector) => {
    const element = document.querySelector<HTMLElement>(query);
    if (!element) throw new Error(`Missing ${query}`);
    return element;
  };
  const fixedBounds = () =>
    ['[data-testid="sidebar-header"]', '[data-testid="sidebar-bottom"]'].map(
      (candidateSelector) => {
        const rect = findElement(candidateSelector).getBoundingClientRect();
        return { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
      },
    );

  const container = findElement();
  const sidebar = findElement('[data-testid="sidebar"]');
  const sidebarEdge =
    sidebar.getBoundingClientRect().right - parseFloat(getComputedStyle(sidebar).borderRightWidth);
  const scrollOffsets = [container].map(
    (element) => sidebarEdge - element.getBoundingClientRect().right,
  );
  const child = container.firstElementChild;
  if (!child) throw new Error("Missing sidebar content");
  const measure = () => {
    const rect = child.getBoundingClientRect();
    return {
      width: rect.width,
      x: rect.x,
      clientWidth: container.clientWidth,
      overflow: container.scrollHeight > container.clientHeight,
      gutter:
        container.offsetWidth -
        container.clientWidth -
        parseFloat(getComputedStyle(container).borderRightWidth) -
        parseFloat(getComputedStyle(container).borderLeftWidth),
    };
  };
  const before = measure();
  const fixedBefore = fixedBounds();
  const initialY = child.getBoundingClientRect().y;
  const filler = document.createElement("div");
  filler.style.cssText = "height:3000px;flex-shrink:0";
  findElement('[data-testid="sidebar-scroll"] nav[aria-label="ページ一覧"]').appendChild(filler);
  const after = measure();
  container.scrollTop = 200;
  const scrolledY = child.getBoundingClientRect().y;
  const fixedAfter = fixedBounds();
  filler.remove();
  const restored = measure();
  return { before, after, restored, fixedBefore, fixedAfter, initialY, scrolledY, scrollOffsets };
}

test("サイドバー幅の代替操作をクリックで調整し、再読み込みとモバイル切替で保持する", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await createVault(page);
  const settingsTrigger = page.getByRole("button", { name: "設定とセキュリティ", exact: true });
  const slider = page.getByRole("slider", { name: "サイドバーの幅" });
  const sidebar = page.getByTestId("sidebar");
  const width = () => sidebar.evaluate((element) => element.getBoundingClientRect().width);
  await settingsTrigger.click();
  await expect(slider).toBeVisible();
  await slider.press("Home");
  await expect.poll(width).toBe(200);
  const bounds = requireValue(await slider.boundingBox());
  await slider.click({ position: { x: Math.floor(bounds.width * 0.75), y: bounds.height / 2 } });
  const clicked = Number(await slider.inputValue());
  expect(clicked).toBeGreaterThan(200);
  expect(clicked).toBeLessThan(648);
  await expect.poll(width).toBe(clicked);
  await slider.press("End");
  await expect.poll(width).toBe(648);
  await page.reload();
  await unlockPasskey(page);
  await expect.poll(width).toBe(648);
  await settingsTrigger.click();
  await expect(slider).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(slider).toHaveCount(0);
  await page.setViewportSize({ width: 1440, height: 900 });
  await expect(slider).toBeVisible();
  await expect.poll(width).toBe(648);
});

test("キーボードでワークスペース設定へ到達し、検索 Escape とフォーカス復帰を維持する", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await createVault(page);

  const switcher = page.getByRole("button", { name: /^ワークスペースを切り替え / });
  await switcher.focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("combobox", { name: "ワークスペースを検索" })).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(
    page.getByRole("button", { name: "ワークスペースの設定", exact: true }),
  ).toBeFocused();
  await page.keyboard.press("Enter");
  const workspaceDialog = page.getByRole("dialog", { name: "設定とセキュリティ" });
  await expect(workspaceDialog).toBeVisible();
  await expect(
    workspaceDialog.getByRole("tab", { name: "ワークスペース", exact: true }),
  ).toHaveAttribute("aria-selected", "true");
  await page.keyboard.press("Escape");
  await expect(workspaceDialog).toHaveCount(0);
  await expect(switcher).toBeFocused();

  const searchToggle = page.getByRole("button", { name: "検索", exact: true });
  await searchToggle.click();
  const searchInput = page.getByLabel("ページを検索");
  await expect(searchInput).toBeFocused();
  await searchInput.fill("使い方");
  await page.keyboard.press("Tab");
  await expect(page.getByRole("button", { name: "検索をクリア", exact: true })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(searchInput).toHaveValue("");
  await expect(searchInput).toBeFocused();
  await page.keyboard.type("使い方");
  await expect(searchInput).toHaveValue("使い方");
  await page.keyboard.press("Escape");
  await expect(searchInput).toHaveValue("");
  await expect(searchInput).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(searchInput).toHaveCount(0);
  await expect(searchToggle).toBeFocused();

  await page.setViewportSize({ width: 390, height: 844 });
  const menu = page.getByRole("button", { name: "メニュー", exact: true });
  await menu.click();
  const sidebarDialog = page.getByRole("dialog", { name: "サイドバー" });
  await expect(sidebarDialog).toBeVisible();

  await sidebarDialog.getByRole("button", { name: "検索", exact: true }).click();
  const mobileSearch = sidebarDialog.getByLabel("ページを検索");
  await expect(mobileSearch).toBeFocused();
  await mobileSearch.fill("使い方");
  await page.keyboard.press("Escape");
  await expect(mobileSearch).toHaveValue("");
  await page.keyboard.press("Escape");
  await expect(mobileSearch).toHaveCount(0);
  await expect(sidebarDialog).toBeVisible();
  await expect(sidebarDialog.getByRole("button", { name: "検索", exact: true })).toBeFocused();

  const mobileSwitcher = sidebarDialog.getByRole("button", { name: /^ワークスペースを切り替え / });
  await mobileSwitcher.focus();
  await page.keyboard.press("Enter");
  await page.keyboard.press("Tab");
  await sidebarDialog
    .getByRole("button", { name: "ワークスペースの設定", exact: true })
    .press("Enter");
  await expect(workspaceDialog).toBeVisible();
  await expect(
    workspaceDialog.getByRole("tab", { name: "ワークスペース", exact: true }),
  ).toHaveAttribute("aria-selected", "true");
  await expect(sidebarDialog).toBeHidden();
  await page.keyboard.press("Escape");
  await expect(workspaceDialog).toHaveCount(0);
  await expect(menu).toBeFocused();
});

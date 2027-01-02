import { type Page, type Locator, test, expect } from "@playwright/test";
import { createVault, chooseLocalVault, passkey } from "../fixtures/browser/veylo.fixture";
import { requireValue } from "../fixtures/required";
async function expectContentFits(locator: Locator) {
  const metrics = await locator.evaluate((element) => ({
    width: element.clientWidth,
    content: element.scrollWidth,
  }));
  expect(metrics.content).toBeLessThanOrEqual(metrics.width + 1);
}
for (const width of [320, 390, 768, 960, 1024, 1440, 1920]) {
  const touch = width <= 960;
  const typography = touch
    ? { input: "16px", inputHeight: 44, editor: "16px", property: "14px" }
    : { input: "13px", inputHeight: 36, editor: "15px", property: "13px" };
  test.describe(`レスポンシブUI ${width}px`, () => {
    test.use({
      viewport: { width, height: 844 },
      isMobile: width <= 600,
      hasTouch: touch,
      reducedMotion: "reduce",
    });
    test("文字・余白を保ち、本文・メニュー・設定が画面内で操作できる", async ({ page }) => {
      await page.goto("/");
      await expectContentFits(page.locator("html"));
      await passkey(page, true);
      await chooseLocalVault(page);
      const accountName = page.getByLabel("アカウント表示名（任意）");
      await expect(accountName).toHaveCSS("font-size", typography.input);
      expect(requireValue(await accountName.boundingBox()).height).toBeGreaterThanOrEqual(
        typography.inputHeight,
      );
      await expectContentFits(page.getByRole("dialog"));
      await page.getByRole("button", { name: "保管したのでパスキーを設定", exact: true }).click();
      const editor = page.locator(".bn-editor");
      await expect(editor).toBeVisible();
      const title = page.getByLabel("ページタイトル");
      await title.fill("画面幅が変わっても読みやすい長いページタイトル".repeat(3));
      await expect(title).toHaveCSS(
        "font-family",
        await editor.evaluate((element) => getComputedStyle(element).fontFamily),
      );
      if (width <= 600) {
        await expect(page.locator('[data-testid="document"]')).toHaveCSS("padding-inline", "12px");
      }
      for (const selector of [
        "html",
        '[data-testid="workspace"]',
        "main",
        '[data-testid="topbar"]',
        '[data-testid="document"]',
        '[data-testid="property-row"]',
      ]) {
        for (const element of await page.locator(selector).all()) await expectContentFits(element);
      }
      await expect(editor).toHaveCSS("font-size", typography.editor);
      for (const label of await page.locator('[data-testid="property-label"]').all()) {
        await expect(label).toHaveCSS("font-size", typography.property);
      }
      if (width <= 960) {
        await expect(page.locator('[data-testid="sidebar"]')).toBeHidden();
        await page.getByRole("button", { name: "メニュー", exact: true }).click();
      }
      await expect(page.locator('[data-testid="sidebar"]')).toBeVisible();
      if (width === 390) {
        const sidebar = page.locator('[data-testid="sidebar"]');
        for (const locator of [
          sidebar.getByRole("button", { name: /^ワークスペースを切り替え / }),
          sidebar.getByRole("button", { name: "検索", exact: true }),
          sidebar.getByRole("button", { name: /すべてのページ/ }),
          sidebar.getByRole("button", { name: "お気に入り", exact: true }),
          sidebar.locator('[data-testid="page-link"]').first(),
          sidebar.getByRole("button", { name: "ページを追加", exact: true }),
          sidebar.getByRole("button", { name: "タグ", exact: true }),
          sidebar.getByRole("button", { name: "設定とセキュリティ", exact: true }),
          sidebar.getByRole("button", { name: "ロック", exact: true }),
          sidebar.getByRole("button", { name: "テーマ切り替え", exact: true }),
        ]) {
          expect(requireValue(await locator.boundingBox()).height).toBeGreaterThanOrEqual(44);
        }
        await sidebar.getByRole("button", { name: "検索", exact: true }).click();
        expect(
          requireValue(await sidebar.locator('[data-testid="sidebar-search"]').boundingBox())
            .height,
        ).toBeGreaterThanOrEqual(44);
        await sidebar.getByRole("button", { name: "検索", exact: true }).click();
      }
      await checkSettingsInShortViewport(page, width);
      if (width <= 960) await page.getByRole("button", { name: "メニュー", exact: true }).click();
      await page.getByRole("button", { name: "テーマ切り替え", exact: true }).click();
      await expect(page.locator(".app")).toHaveClass(/dark/);
      await expectContentFits(page.locator("main"));
      if (width <= 960) {
        // The drawer remains usable even when fixed sections cannot fit vertically.
        await page.getByRole("button", { name: "ロック", exact: true }).click();
        await expect(
          page.getByRole("heading", { name: "保管庫のロックを解除", exact: true }),
        ).toBeVisible();
      } else {
        const headerY = requireValue(await page.locator('[data-testid="topbar"]').boundingBox()).y;
        await editor.locator(".bn-block-content").last().scrollIntoViewIfNeeded();
        expect(await page.evaluate(() => document.documentElement.scrollTop)).toBeGreaterThan(0);
        expect(
          requireValue(await page.locator('[data-testid="topbar"]').boundingBox()).y,
        ).toBeCloseTo(headerY, 0);
        expect(
          requireValue(await page.locator('[data-testid="sidebar"]').boundingBox()).y,
        ).toBeCloseTo(0, 0);
      }
    });
  });
}

for (const width of [390, 1440]) {
  test.describe(`エディタの縦幅 ${width}px`, () => {
    test.use({ viewport: { width, height: 844 }, isMobile: width <= 600, hasTouch: width <= 600 });

    test("短い本文は残りの画面を埋め、長い本文はページ全体でスクロールする", async ({ page }) => {
      await createVault(page);
      if (width <= 600) await page.getByRole("button", { name: "メニュー", exact: true }).click();
      await page.getByRole("button", { name: "ページを追加", exact: true }).click();
      const close = page.getByRole("button", { name: "メニューを閉じる", exact: true });
      if (await close.isVisible()) await close.click();
      await expect(page.getByLabel("ページタイトル")).toHaveValue("無題のページ");
      const editor = page.locator(".bn-editor");
      await expect(editor).toBeVisible();
      await editor.click();
      await page.keyboard.insertText("短い本文");
      await expect
        .poll(() =>
          editor.evaluate(
            (element) =>
              element.getBoundingClientRect().bottom >= window.innerHeight - 1 &&
              document.documentElement.scrollHeight <= window.innerHeight + 1,
          ),
        )
        .toBe(true);
      await editor.press("End");
      await page.keyboard.insertText("長い本文 ".repeat(600));
      await expect
        .poll(() => editor.evaluate((element) => element.clientHeight > window.innerHeight))
        .toBe(true);
      await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
      expect(await page.evaluate(() => document.documentElement.scrollTop)).toBeGreaterThan(0);
      expect(await editor.evaluate((element) => element.scrollTop)).toBe(0);
      expect(
        await editor.evaluate((element) => element.scrollHeight - element.clientHeight),
      ).toBeLessThanOrEqual(1);
    });
  });
}

test.describe("スマートフォンのヘッダー", () => {
  test.use({ viewport: { width: 320, height: 844 }, isMobile: true, hasTouch: true });

  test("同期ラベルをタップで開き、メニューをキーボードで閉じられる", async ({ page, context }) => {
    await createVault(page);
    const topbar = page.locator('[data-testid="topbar"]');
    const sync = topbar.getByRole("button", { name: /^同期ステータス/ });
    const quickOpen = topbar.getByRole("button", { name: "ページへ移動", exact: true });
    const menu = topbar.getByRole("button", { name: "メニュー", exact: true });
    const menuBounds = requireValue(await menu.boundingBox());
    const quickOpenBounds = requireValue(await quickOpen.boundingBox());
    const syncBounds = requireValue(await sync.boundingBox());
    expect(quickOpenBounds.y).toBeCloseTo(menuBounds.y, 0);
    expect(syncBounds.y).toBeCloseTo(menuBounds.y, 0);
    expect(menuBounds.width).toBeGreaterThanOrEqual(44);
    expect(menuBounds.height).toBeGreaterThanOrEqual(44);
    expect(quickOpenBounds.width).toBeGreaterThanOrEqual(44);
    expect(quickOpenBounds.height).toBeGreaterThanOrEqual(44);
    expect(syncBounds.width).toBeGreaterThanOrEqual(44);
    expect(syncBounds.height).toBeGreaterThanOrEqual(44);
    expect(syncBounds.x + syncBounds.width).toBeGreaterThan(300);
    await expectContentFits(topbar);
    await expect(sync).toHaveText("");
    await context.setOffline(true);
    await expect(sync).toHaveAccessibleName("同期ステータス（オフライン）");
    await sync.tap();
    const status = page.getByRole("dialog", { name: "同期ステータス" });
    await expect(status.getByText("オフライン", { exact: true })).toBeVisible();
    await page.getByLabel("ページタイトル").tap();
    await expect(status).toBeHidden();
    await menu.press("Enter");
    await expect(page.getByRole("button", { name: "メニューを閉じる" })).toBeFocused();
    const drawer = page.getByRole("dialog", { name: "サイドバー" });
    await expect(drawer).toHaveAttribute("aria-modal", "true");
    const titleInput = page.getByLabel("ページタイトル");
    await expect
      .poll(() => titleInput.evaluate((element) => element.closest("[inert]") !== null))
      .toBe(true);
    await titleInput.evaluate((element) => element.focus());
    await expect(titleInput).not.toBeFocused();
    const first = drawer.getByRole("button", { name: /^ワークスペースを切り替え/ });
    const last = drawer.getByRole("button", { name: "テーマ切り替え", exact: true });
    await first.focus();
    await page.keyboard.press("Shift+Tab");
    await expect(last).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(first).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(menu).toBeFocused();
    await expect(menu).toHaveAttribute("aria-expanded", "false");
    const sidebar = page.locator('[data-testid="sidebar"]');
    await expect(sidebar).toBeHidden();
    await expect(titleInput).toBeEditable();
    await menu.tap();
    await expect(sidebar).toBeVisible();
    await page.touchscreen.tap(310, 400);
    await expect(sidebar).toBeHidden();
    await menu.tap();
    await expect(sidebar).toBeVisible();
    await page.getByRole("button", { name: "メニューを閉じる", exact: true }).tap();
    await expect(sidebar).toBeHidden();
    await menu.tap();
    await page
      .getByRole("navigation", { name: "ページ一覧" })
      .getByRole("button", { name: /使い方/ })
      .tap();
    await expect(sidebar).toBeHidden();
    const title = page.getByLabel("ページタイトル");
    await title.fill("モバイルで編集できる");
    await expect(title).toHaveValue("モバイルで編集できる");
  });

  for (const width of [320, 390]) {
    test(`長いパンくずでも ${width}px でトップバー操作が1行に収まり44pxタップ領域を保つ`, async ({
      page,
    }) => {
      await page.setViewportSize({ width, height: 844 });
      await createVault(page);
      const parentTitle = "とても長い親ページ名".repeat(6);
      const title = page.getByLabel("ページタイトル");
      await title.fill(parentTitle);
      await page.getByRole("button", { name: "メニュー", exact: true }).click();
      await page.getByRole("button", { name: "ページを追加", exact: true }).click();
      await page.getByRole("button", { name: "メニューを閉じる", exact: true }).click();
      await title.fill("さらにとても長い子ページタイトル".repeat(6));
      await page.getByRole("button", { name: /^親ページ / }).click();
      await page.getByRole("option", { name: parentTitle, exact: true }).tap();

      const topbar = page.locator('[data-testid="topbar"]');
      const menu = topbar.getByRole("button", { name: "メニュー", exact: true });
      const quickOpen = topbar.getByRole("button", { name: "ページへ移動", exact: true });
      const sync = topbar.getByRole("button", { name: /^同期ステータス/ });

      const menuBounds = requireValue(await menu.boundingBox());
      const quickOpenBounds = requireValue(await quickOpen.boundingBox());
      const syncBounds = requireValue(await sync.boundingBox());

      expect(quickOpenBounds.y).toBeCloseTo(menuBounds.y, 0);
      expect(syncBounds.y).toBeCloseTo(menuBounds.y, 0);
      for (const bounds of [menuBounds, quickOpenBounds, syncBounds]) {
        expect(bounds.width).toBeGreaterThanOrEqual(44);
        expect(bounds.height).toBeGreaterThanOrEqual(44);
      }
      expect(syncBounds.x + syncBounds.width).toBeLessThanOrEqual(width);
      await expectContentFits(topbar);
      await expectContentFits(page.locator("html"));
    });
  }
});

test("画面幅とメニューの開閉を往復しても検索・フィルター・編集状態を保持する", async ({ page }) => {
  await page.setViewportSize({ width: 961, height: 844 });
  await createVault(page);
  const title = page.getByLabel("ページタイトル");
  await title.fill("保持する編集内容");
  const sidebar = page.getByTestId("sidebar");
  await expect(page.getByRole("complementary", { name: "サイドバー" })).toBeVisible();
  await page.getByRole("button", { name: "検索", exact: true }).click();
  const search = page.getByRole("textbox", { name: "ページを検索" });
  await search.fill("保持する");
  await page.getByRole("button", { name: "お気に入り", exact: true }).click();
  const menu = page.getByRole("button", { name: "メニュー", exact: true });
  const drawer = page.getByRole("dialog", { name: "サイドバー" });
  await page.setViewportSize({ width: 960, height: 844 });
  await expect(sidebar).toBeHidden();
  await menu.click();
  await expect(drawer).toBeVisible();
  await expect(page.locator('button[aria-label="メニュー"]')).toHaveAttribute(
    "aria-controls",
    "workspace-sidebar",
  );
  await expect(drawer).toHaveAttribute("id", "workspace-sidebar");
  await expect(search).toHaveValue("保持する");
  await expect(drawer.getByRole("button", { name: "お気に入り", exact: true })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await page.setViewportSize({ width: 961, height: 844 });
  await expect(page.getByRole("complementary", { name: "サイドバー" })).toBeVisible();
  await expect(search).toHaveValue("保持する");
  const separator = page.getByRole("separator", { name: "サイドバーの幅を変更" });
  await expect(separator).toBeVisible();
  await expect(separator).toHaveAttribute("aria-controls", "workspace-sidebar");
  await expect(sidebar).toHaveAttribute("id", "workspace-sidebar");
  await page.setViewportSize({ width: 960, height: 844 });
  await expect(sidebar).toBeHidden();
  await menu.click();
  await expect(search).toHaveValue("保持する");
  await drawer.getByRole("button", { name: "メニューを閉じる", exact: true }).click();
  await expect(menu).toBeFocused();
  await expect(title).toHaveValue("保持する編集内容");
  await expect(page.getByTestId("sidebar")).toHaveCount(1);
});

test("モバイルサイドバー表示中は背景の長文をスクロールできない", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await createVault(page);
  const editor = page.locator(".bn-editor");
  await editor.press("End");
  await page.keyboard.insertText("長い本文 ".repeat(600));
  await expect
    .poll(() => editor.evaluate((element) => element.clientHeight > window.innerHeight))
    .toBe(true);
  const menu = page.getByRole("button", { name: "メニュー", exact: true });
  await menu.focus();
  await page.evaluate(() => window.scrollTo(0, 300));
  const scrollY = () => page.evaluate(() => window.scrollY);
  await expect.poll(scrollY).toBe(300);
  await menu.click();
  const drawer = page.getByRole("dialog", { name: "サイドバー" });
  await expect(drawer).toBeVisible();
  await expect.poll(scrollY).toBe(300);
  await page.mouse.move(380, 400);
  await page.mouse.wheel(0, 500);
  await page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      ),
  );
  expect(await scrollY()).toBe(300);
  await page.keyboard.press("Escape");
  await expect(drawer).toBeHidden();
  await expect(menu).toBeFocused();
  expect(await scrollY()).toBe(300);
  await page.mouse.wheel(0, 500);
  await expect.poll(scrollY).toBeGreaterThan(300);
});

async function touchDrag(page: Page, fromX: number, toX: number) {
  const cdp = await page.context().newCDPSession(page);
  const y = 360;
  try {
    await cdp.send("Input.dispatchTouchEvent", {
      type: "touchStart",
      touchPoints: [{ x: fromX, y, id: 1 }],
    });
    const steps = 8;
    for (let i = 1; i <= steps; i++) {
      const x = Math.round(fromX + ((toX - fromX) * i) / steps);
      await cdp.send("Input.dispatchTouchEvent", {
        type: "touchMove",
        touchPoints: [{ x, y, id: 1 }],
      });
    }
    await cdp.send("Input.dispatchTouchEvent", {
      type: "touchEnd",
      touchPoints: [],
    });
  } finally {
    await cdp.detach();
  }
}

test.describe("モバイルサイドバーのスワイプ開閉", () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

  // Isolate the browser's native scroll gesture so it cannot cancel the next edge swipe.
  test("実タッチ入力で中央から右にスワイプしても開かない", async ({ page }) => {
    await createVault(page);
    const sidebar = page.getByTestId("sidebar");
    await expect(sidebar).toBeHidden();
    await touchDrag(page, 160, 320);
    await expect(sidebar).toBeHidden();
  });

  test("実タッチ入力で左端から右にスワイプして開き、左にスワイプして閉じる", async ({ page }) => {
    await createVault(page);
    const sidebar = page.getByTestId("sidebar");
    const drawer = page.getByRole("dialog", { name: "サイドバー" });
    await expect(sidebar).toBeHidden();
    await touchDrag(page, 18, 200);
    await expect(drawer).toBeVisible();
    await expect(drawer).toHaveAttribute("aria-modal", "true");
    await expect(page.getByRole("button", { name: "メニューを閉じる", exact: true })).toBeFocused();
    await expect(sidebar).toHaveCount(1);

    // Swiping left on the open sidebar closes it and keeps left-edge editor hit-testing intact
    await touchDrag(page, 240, 60);
    await expect(sidebar).toBeHidden();
    const title = page.getByLabel("ページタイトル");
    await expect
      .poll(async () =>
        page.evaluate(() => {
          const input = document.querySelector<HTMLElement>('[aria-label="ページタイトル"]');
          if (!input) return false;
          const rect = input.getBoundingClientRect();
          const topEl = document.elementFromPoint(rect.left + 4, rect.top + 12);
          return topEl !== null && (topEl === input || input.contains(topEl));
        }),
      )
      .toBe(true);
    await title.click({ position: { x: 4, y: 12 } });
    await expect(title).toBeFocused();
    await title.fill("スワイプ後に編集できる");
    await expect(title).toHaveValue("スワイプ後に編集できる");
  });
});

for (const hasTouch of [false, true]) {
  test.describe(hasTouch ? "ドロップダウン（タッチ）" : "ドロップダウン（マウス）", () => {
    test.use({
      hasTouch,
      viewport: { width: hasTouch ? 390 : 1440, height: 900 },
      reducedMotion: "reduce",
    });
    test("検索欄と選択肢の寸法が入力前後で揃う", async ({ page }) => {
      await createVault(page);
      await checkDropdownSize(page, {
        trigger: /^タグ /,
        placeholder: "検索・新規追加（カンマ区切り可）",
        query: "はじめに",
        hasTouch,
      });
      await checkDropdownSize(page, {
        trigger: /^親ページ /,
        placeholder: "親ページを検索",
        query: "なし",
        hasTouch,
      });
      if (hasTouch) await page.getByRole("button", { name: "メニュー", exact: true }).click();
      await checkDropdownSize(page, {
        trigger: /^ワークスペースを切り替え/,
        placeholder: "ワークスペースを検索",
        query: "マイ",
        hasTouch,
      });
      await page.getByRole("button", { name: "検索", exact: true }).click();
      await expect(page.locator('[data-testid="sidebar-search"]')).not.toContainText("⌕");
    });

    test("長い日本語の親ページ名を省略せず区別して選択できる", async ({ page }) => {
      await page.setViewportSize({ width: 1440, height: 900 });
      await createVault(page);
      const prefix = "長い日本語の共通ページ名".repeat(8);
      const names = [`${prefix}甲`, `${prefix}乙`];
      const title = page.getByLabel("ページタイトル");
      const add = page.getByRole("button", { name: "ページを追加", exact: true });
      for (const name of names) {
        await title.fill(name);
        await add.click();
        await expect(title).toHaveValue("無題のページ");
      }
      await title.fill("子ページ");
      if (hasTouch) await page.setViewportSize({ width: 390, height: 900 });
      const trigger = page.getByRole("button", { name: /^親ページ / });
      await trigger.click();
      const short = page.getByRole("option", { name: "親ページなし", exact: true });
      const shortHeight = requireValue(await short.boundingBox()).height;
      for (const name of names) {
        const option = page.getByRole("option", { name, exact: true });
        await expect(option).toBeVisible();
        await expect(option).toHaveCSS("white-space", "normal");
        await expectContentFits(option);
        expect(requireValue(await option.boundingBox()).height).toBeGreaterThan(shortHeight);
        expect(await option.evaluate((element) => element.scrollHeight)).toBeLessThanOrEqual(
          await option.evaluate((element) => element.clientHeight + 1),
        );
      }
      const target = page.getByRole("option", { name: names[1], exact: true });
      if (hasTouch) await target.tap();
      else await target.click();
      await expect(trigger).toHaveAccessibleName(`親ページ ${names[1]}`);
    });
  });
}

async function checkDropdownSize(
  page: Page,
  {
    trigger,
    placeholder,
    query,
    hasTouch,
  }: { trigger: string | RegExp; placeholder: string; query: string; hasTouch: boolean },
) {
  const triggerButton = page.getByRole("button", { name: trigger, exact: true });
  await triggerButton.press("Enter");
  const input = page.getByPlaceholder(placeholder, { exact: true });
  const option = page.getByRole("option").first();
  await expect(input).toBeFocused();
  await expect(input).not.toHaveCSS("outline-style", "none");
  for (const text of ["", query]) {
    await input.fill(text);
    const expectedFontSize = hasTouch
      ? "16px"
      : await option.evaluate((el) => getComputedStyle(el).fontSize);
    await expect(input).toHaveCSS("font-size", expectedFontSize);
    type RectBounds = { x: number; width: number; height: number };
    const measured: { bounds: { search: RectBounds; option: RectBounds } | null } = {
      bounds: null,
    };
    await expect
      .poll(async () => {
        let triggerHandle: Awaited<ReturnType<typeof triggerButton.elementHandle>> | undefined;
        let inputHandle: Awaited<ReturnType<typeof input.elementHandle>> | undefined;
        let optionHandle: Awaited<ReturnType<typeof option.elementHandle>> | undefined;
        try {
          [triggerHandle, inputHandle, optionHandle] = await Promise.all([
            triggerButton.elementHandle(),
            input.elementHandle(),
            option.elementHandle(),
          ]);
          const result = await page.evaluate(
            ([trg, inp, opt]) => {
              const popup = inp.parentElement;
              if (!popup || popup.hasAttribute("data-placing")) return null;
              const t = trg.getBoundingClientRect();
              const p = popup.getBoundingClientRect();
              const belowTrigger = Math.abs(p.top - t.bottom) <= 16;
              const aboveTrigger = Math.abs(t.top - p.bottom) <= 16;
              if (!belowTrigger && !aboveTrigger) return null;
              const s = inp.getBoundingClientRect();
              const o = opt.getBoundingClientRect();
              if (s.width <= 0 || o.width <= 0) return null;
              return {
                search: { x: s.x, width: s.width, height: s.height },
                option: { x: o.x, width: o.width, height: o.height },
              };
            },
            [triggerHandle, inputHandle, optionHandle] as const,
          );
          if (!result) return false;
          measured.bounds = result;
          return true;
        } finally {
          await Promise.all([
            triggerHandle?.dispose(),
            inputHandle?.dispose(),
            optionHandle?.dispose(),
          ]);
        }
      })
      .toBe(true);
    const { search: searchBounds, option: optionBounds } = requireValue(measured.bounds);
    expect(searchBounds.x).toBeCloseTo(optionBounds.x, 0);
    expect(searchBounds.width).toBeCloseTo(optionBounds.width, 0);
    expect(searchBounds.height).toBeCloseTo(optionBounds.height, 0);
    if (hasTouch) {
      expect(searchBounds.height).toBeGreaterThanOrEqual(44);
      expect(optionBounds.height).toBeGreaterThanOrEqual(44);
    }
  }
  await input.press("Escape");
  await expect(input).toBeHidden();
  await expect(triggerButton).toBeFocused();
}

async function checkSettingsInShortViewport(page: Page, width: number) {
  await expectContentFits(page.locator('[data-testid="sidebar"]'));
  const settingsTrigger = page.getByRole("button", { name: "設定とセキュリティ", exact: true });
  await settingsTrigger.click();
  const dialog = page.getByRole("dialog", { name: "設定とセキュリティ", exact: true });
  for (const section of [
    "データとバックアップ",
    "ワークスペース",
    "セキュリティと復旧",
    "アカウントと端末",
  ]) {
    await dialog.getByRole("tab", { name: section, exact: true }).click();
    await expectContentFits(dialog);
  }
  await dialog.getByRole("tab", { name: "セキュリティと復旧", exact: true }).click();
  await dialog.getByText("暗号鍵の更新", { exact: true }).click();
  await page.setViewportSize({ width, height: 420 });
  await expectContentFits(dialog);
  await expect(dialog).toHaveCSS("overflow-y", "auto");
  await expect(dialog).toHaveCSS("scrollbar-gutter", "stable");
  await expect
    .poll(async () => {
      const bounds = requireValue(await dialog.boundingBox());
      return (
        bounds.x >= 0 &&
        bounds.y >= 0 &&
        bounds.x + bounds.width <= width &&
        bounds.y + bounds.height <= 420
      );
    })
    .toBe(true);
  await dialog.getByLabel("復旧キー", { exact: true }).fill("入力できる");
  expect(await dialog.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
  await dialog.getByRole("button", { name: "閉じる", exact: true }).click();
  await expect(dialog).toBeHidden();
  if (width > 960) await expect(settingsTrigger).toBeFocused();
}

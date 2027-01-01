import { AxeBuilder } from "@axe-core/playwright";
import { expect, test, type Locator, type Page } from "@playwright/test";

function storyUrl(id: string, theme?: "light" | "dark") {
  const globals = theme ? `theme:${theme};a11y.manual:!true` : "a11y.manual:!true";
  return `/iframe.html?id=${id}&globals=${globals}`;
}

async function checkAccessibility(page: Page) {
  const result = await new AxeBuilder({ page })
    .include(".story-canvas")
    // Ariakit portals focus-trap sentinel spans (`[data-focus-trap]`) inside `.veylo-editor`.
    .exclude("[data-focus-trap]")
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
    .analyze();
  expect(result.violations).toEqual([]);
}

async function themeColors(canvas: Locator) {
  return canvas.evaluate((element) => {
    const style = getComputedStyle(element);
    const probe = document.createElement("span");
    probe.hidden = true;
    element.append(probe);
    const resolve = (token: string) => {
      const value = style.getPropertyValue(token).trim();
      if (!CSS.supports("color", value)) throw new Error(`Invalid color token: ${token}`);
      probe.style.color = value;
      return getComputedStyle(probe).color;
    };
    try {
      return { paper: resolve("--paper"), ink: resolve("--ink"), canvas: resolve("--canvas") };
    } finally {
      probe.remove();
    }
  });
}

function linear(value: string | undefined) {
  const channel = Number(value) / 255;
  return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
}

function luminance(color: string) {
  const match = /^rgb\((\d+), (\d+), (\d+)\)$/.exec(color);
  if (!match) throw new Error(`Expected an opaque RGB color: ${color}`);
  return 0.2126 * linear(match[1]) + 0.7152 * linear(match[2]) + 0.0722 * linear(match[3]);
}

async function checkControlContrast(
  control: Locator,
  surrounding: string,
  edge: "borderTopColor" | "outlineColor",
) {
  const colors = await control.evaluate((element, property) => {
    const style = getComputedStyle(element);
    return { edge: style[property], background: style.backgroundColor };
  }, edge);
  for (const background of [colors.background, surrounding]) {
    const a = luminance(colors.edge);
    const b = luminance(background);
    expect((Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)).toBeGreaterThanOrEqual(3);
  }
}

async function checkSelection(page: Page, theme: "light" | "dark") {
  await page.goto(storyUrl("primitives-searchselect--default", theme));
  const trigger = page.getByRole("button", { name: "表示順 タイトル順" });
  await expect(trigger).toBeVisible();
  const canvas = page.locator(".story-canvas");
  const colors = await themeColors(canvas);
  await expect(canvas).toHaveCSS("background-color", colors.paper);
  await expect(trigger).toHaveCSS("color", colors.ink);
  if (theme === "dark") await checkControlContrast(trigger, colors.paper, "borderTopColor");
  await checkAccessibility(page);
  await trigger.focus();
  if (theme === "dark") {
    await expect(trigger).toHaveCSS("outline-style", "solid");
    await checkControlContrast(trigger, colors.paper, "outlineColor");
  }
  await page.keyboard.press("Enter");
  const search = page.getByRole("combobox", { name: "表示順を検索" });
  await expect(search).toBeVisible();
  await expect(page.getByRole("listbox", { name: "表示順", exact: true })).toBeVisible();
  await expect(page.getByRole("option", { name: "更新順" })).toBeVisible();
  await expect(search).toHaveCSS("background-color", colors.canvas);
  if (theme === "dark") {
    await checkControlContrast(search, colors.paper, "borderTopColor");
    await search.focus();
    await expect(search).toHaveCSS("outline-style", "solid");
    await checkControlContrast(search, colors.paper, "outlineColor");
  }
  await checkAccessibility(page);
  await search.fill("該当なしの検索");
  const result = page.getByRole("status", { name: "検索結果" });
  await expect(result).toHaveText("結果が見つかりません");
  await expect(search).toBeFocused();
  await search.fill("更新");
  await expect(result).toHaveText("");
  const option = page.getByRole("option", { name: "更新順" });
  await expect(option).toBeVisible();
  await option.click();
  await expect(page.getByRole("button", { name: "表示順 更新順" })).toBeVisible();
  return colors;
}

for (const viewport of [
  { width: 1280, height: 900 },
  { width: 390, height: 844 },
]) {
  test(`catalog applies themes and supports selection: ${viewport.width}`, async ({ page }) => {
    await page.setViewportSize(viewport);
    const light = await checkSelection(page, "light");
    const dark = await checkSelection(page, "dark");
    expect(dark).not.toEqual(light);
  });

  test(`dark field and button boundaries remain visible: ${viewport.width}`, async ({ page }) => {
    await page.setViewportSize(viewport);
    for (const { story, role, name } of [
      { story: "field--default", role: "textbox", name: "タイトル" },
      { story: "button--default", role: "button", name: "保存" },
    ] as const) {
      await page.goto(storyUrl(`primitives-${story}`, "dark"));
      const control = page.getByRole(role, { name });
      await expect(control).toBeVisible();
      const { paper } = await themeColors(page.locator(".story-canvas"));
      await checkControlContrast(control, paper, "borderTopColor");
      await page.keyboard.press("Tab");
      await expect(control).toBeFocused();
      await expect(control).toHaveCSS("outline-style", "solid");
      await checkControlContrast(control, paper, "outlineColor");
      await checkAccessibility(page);
    }
  });
}

test("dialog opens and closes from the catalog", async ({ page }) => {
  await page.goto(storyUrl("primitives-dialog--default"));
  const trigger = page.getByRole("button", { name: "確認を開く" });
  await trigger.click();
  const dialog = page.getByRole("dialog", { name: "確認" });
  await expect(dialog).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(trigger).toBeFocused();

  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(storyUrl("primitives-dialog--large"));
  await trigger.click();
  await expect(dialog).toBeVisible();
  const box = await dialog.boundingBox();
  expect(box?.width).toBeGreaterThan(560);
  await checkAccessibility(page);
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(storyUrl("primitives-dialog--long-form-content"));
  await page.evaluate(() => {
    const root = document.documentElement.style;
    root.setProperty("--vv-top", "40px");
    root.setProperty("--vv-left", "0px");
    root.setProperty("--vv-width", "390px");
    root.setProperty("--vv-height", "360px");
    root.setProperty("--vv-center-x", "195px");
    root.setProperty("--vv-center-y", "220px");
    root.setProperty("--safe-area-top", "16px");
    root.setProperty("--safe-area-bottom", "12px");
  });
  await page.getByRole("button", { name: "確認を開く" }).click();
  const compactDialog = page.getByRole("dialog", { name: "設定と確認" });
  await expect(compactDialog).toBeVisible();
  const dialogFitsVv = await compactDialog.evaluate((el) => {
    const rect = el.getBoundingClientRect();
    return (
      rect.top >= 40 + 16 && rect.bottom <= 40 + 360 - 12 + 1 && el.scrollHeight > el.clientHeight
    );
  });
  expect(dialogFitsVv).toBe(true);
  await checkAccessibility(page);
  await compactDialog.getByRole("button", { name: "閉じる", exact: true }).click();
  await expect(compactDialog).toBeHidden();
});

test("tag catalog adds comma-separated tags and retains options when selection changes", async ({
  page,
}) => {
  await page.goto(storyUrl("primitives-tagselect--default"));
  const trigger = page.getByRole("button", { name: /^タグ /u });
  const search = page.getByRole("combobox", { name: "タグを検索", exact: true });
  await trigger.click();
  await expect(search).toBeVisible();
  await expect(page.getByRole("listbox", { name: "タグ", exact: true })).toBeVisible();
  await checkAccessibility(page);
  const query = "仕事, 新規, , 調査, 新規";
  await search.fill(query);
  await expect(page.getByRole("status", { name: "検索結果" })).toHaveText("");
  await page.getByRole("option", { name: `「${query}」を追加`, exact: true }).click();
  await expect(trigger).toHaveAccessibleName("タグ 仕事, 新規, 調査");
  await page.keyboard.press("Escape");
  await expect(search).toBeHidden();
  await trigger.click();
  await expect(search).toBeVisible();
  await search.fill("");
  const added = page.getByRole("option", { name: "新規", exact: true });
  await expect(added).toHaveAttribute("aria-selected", "true");
  await added.click();
  await expect(trigger).toHaveAccessibleName("タグ 仕事, 調査");
  await page.keyboard.press("Escape");
  await expect(search).toBeHidden();
  await trigger.click();
  await expect(search).toBeVisible();
  await search.fill("新規");
  await expect(added).toHaveAttribute("aria-selected", "false");
  await added.click();
  await expect(trigger).toHaveAccessibleName("タグ 仕事, 調査, 新規");
});

test("notice variants preserve announcement semantics", async ({ page }) => {
  await page.goto(storyUrl("primitives-notice--error"));
  await expect(page.getByRole("alert")).toHaveText("処理に失敗しました。");
  await checkAccessibility(page);
  await page.goto(storyUrl("primitives-notice--success"));
  await expect(page.getByRole("status")).toHaveText("保存しました。");
  await checkAccessibility(page);
  await page.goto(storyUrl("primitives-notice--default"));
  await expect(page.getByText("接続状態を確認してください。")).toBeVisible();
  await expect(page.getByRole("alert")).toHaveCount(0);
});

test("disclosure opens and closes with the keyboard", async ({ page }) => {
  await page.goto(storyUrl("primitives-disclosure--default"));
  const summary = page.getByText("詳細設定", { exact: true });
  const content = page.getByText("詳細情報の例");
  await expect(content).toBeHidden();
  await summary.focus();
  await page.keyboard.press("Enter");
  await expect(content).toBeVisible();
  await expect(summary).toBeFocused();
  await checkAccessibility(page);
  await page.keyboard.press("Space");
  await expect(content).toBeHidden();
});

test("search announces the committed IME result and repeated empty searches", async ({ page }) => {
  await page.goto(storyUrl("primitives-searchselect--default"));
  await page.getByRole("button", { name: "表示順 タイトル順" }).click();
  const search = page.getByRole("combobox", { name: "表示順を検索" });
  const result = page.getByRole("status", { name: "検索結果" });
  await search.dispatchEvent("compositionstart");
  await search.fill("該当なし");
  await expect(result).toHaveText("");
  await search.dispatchEvent("compositionend", { data: "該当なし" });
  await expect(result).toHaveText("結果が見つかりません");
  await expect(search).toBeFocused();
  await search.fill("");
  await expect(result).toHaveText("");
  await search.fill("該当なし");
  await expect(result).toHaveText("結果が見つかりません");
});

test("empty select exposes its initial empty result", async ({ page }) => {
  await page.goto(storyUrl("primitives-searchselect--empty"));
  await page.getByRole("button", { name: "表示順" }).click();
  await expect(page.getByRole("status", { name: "検索結果" })).toHaveText("結果が見つかりません");
});

for (const theme of ["light", "dark"] as const) {
  test(`tokens catalog and icon button sizes render consistently: ${theme}`, async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto(storyUrl("foundations-tokens--catalog", theme));
    await expect(page.getByRole("heading", { name: "操作サイズ" })).toBeVisible();
    await expect(page.getByRole("heading", { name: "影・無効状態・レイヤー" })).toBeVisible();
    await checkAccessibility(page);

    for (const story of [
      "editor-slashmenu--default",
      "editor-slashmenu--long-labels",
      "editor-slashmenu--empty",
    ]) {
      await page.goto(storyUrl(story, theme));
      await expect(page.locator(".bn-suggestion-menu")).toBeVisible();
      if (story === "editor-slashmenu--empty") {
        await expect(
          page.getByRole("listbox", { name: "ブロックを挿入", exact: true }),
        ).toHaveCount(1);
        await expect(page.getByRole("status", { name: "検索結果", exact: true })).toHaveText(
          "一致するブロックがありません",
        );
      } else {
        await expect(
          page.getByRole("listbox", { name: "ブロックを挿入", exact: true }),
        ).toBeVisible();
        await expect(page.getByRole("option").first()).toBeVisible();
      }
      await checkAccessibility(page);
    }

    for (const story of [
      "editor-mentionmenu--default",
      "editor-mentionmenu--with-uncached-backlink-limit",
      "editor-mentionmenu--long-labels",
      "editor-mentionmenu--empty",
    ]) {
      await page.goto(storyUrl(story, theme));
      await expect(page.locator(".bn-mention-menu")).toBeVisible();
      if (story === "editor-mentionmenu--empty") {
        await expect(
          page.getByRole("listbox", { name: "ページをメンション", exact: true }),
        ).toHaveCount(1);
        await expect(page.getByRole("status", { name: "検索結果", exact: true })).toHaveText(
          "一致するページがありません",
        );
      } else {
        await expect(
          page.getByRole("listbox", { name: "ページをメンション", exact: true }),
        ).toBeVisible();
        await expect(page.getByRole("option").first()).toBeVisible();
      }
      await checkAccessibility(page);
    }

    for (const [story, expected] of [
      ["primitives-iconbutton--small", 28],
      ["primitives-iconbutton--row", 32],
      ["primitives-iconbutton--default", 36],
    ] as const) {
      await page.goto(storyUrl(story, theme));
      const button = page.getByRole("button", { name: "お気に入り", exact: true });
      await expect(button).toBeVisible();
      const box = await button.boundingBox();
      expect(box?.width).toBe(expected);
      expect(box?.height).toBe(expected);
      await checkAccessibility(page);
    }
  });

  test(`recovery key field preserves native input contracts: ${theme}`, async ({ page }) => {
    await page.goto(storyUrl("forms-recoverykeyfield--default", theme));
    const field = page.getByLabel("復旧キー", { exact: true });
    await expect(field).toHaveAttribute("type", "password");
    await expect(field).toHaveAttribute("autocomplete", "off");
    await expect(field).toHaveAttribute("required", "");
    await field.fill("fake-example");
    await expect(field).toHaveValue("fake-example");
    await checkAccessibility(page);
    await page.goto(storyUrl("forms-recoverykeyfield--optional", theme));
    const optional = page.getByLabel("復旧キー（任意）", { exact: true });
    await expect(optional).not.toHaveAttribute("required");
    await page.goto(storyUrl("forms-recoverykeyfield--disabled", theme));
    await expect(page.getByLabel("復旧キー", { exact: true })).toBeDisabled();
  });

  for (const viewport of [
    { width: 1280, height: 900 },
    { width: 390, height: 844 },
  ]) {
    test(`quick open dialog supports keyboard search, IME, and focus return: ${theme} ${viewport.width}`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport);
      await page.goto(storyUrl("pages-quickopendialog--default", theme));
      const trigger = page.getByRole("button", { name: "ページへ移動を開く", exact: true });
      await trigger.click();

      const dialog = page.getByRole("dialog", { name: "ページへ移動" });
      const search = page.getByRole("combobox", { name: "移動先のページを検索" });
      const result = dialog.getByRole("status", { name: "検索結果" });
      await expect(dialog).toBeVisible();
      await expect(search).toBeFocused();
      await checkAccessibility(page);
      const filters = dialog.getByRole("button", { name: "絞り込み", exact: true });
      await filters.click();
      await expect(dialog.getByLabel("更新日（開始）")).toBeVisible();
      await checkAccessibility(page);
      await filters.click();
      await search.focus();

      await search.dispatchEvent("compositionstart");
      await search.fill("該当なし");
      await expect(result).toHaveText("");
      await search.dispatchEvent("compositionend", { data: "該当なし" });
      await expect(result).toHaveText("該当するページが見つかりません");

      await page.keyboard.press("Escape");
      await expect(dialog).toBeHidden();
      await expect(trigger).toBeFocused();

      await trigger.click();
      await search.fill("キーボード");
      await page.keyboard.press("Enter");
      await expect(dialog).toBeHidden();
      await expect(page.getByText("現在のページ: キーボード移動の仕様")).toBeVisible();

      await trigger.click();
      await search.fill("> テーマ");
      await expect(
        dialog.getByRole("option", { name: "ダークテーマに切り替え", exact: true }),
      ).toBeVisible();
      await checkAccessibility(page);
      await page.keyboard.press("Enter");
      await expect(dialog).toBeHidden();
      await expect(page.getByText("最後に実行したコマンド: ダークテーマに切り替え")).toBeVisible();

      await page.goto(storyUrl("pages-quickopendialog--read-only-commands", theme));
      await page.getByRole("button", { name: "ページへ移動を開く", exact: true }).click();
      const readOnlyDialog = page.getByRole("dialog", { name: "ページへ移動" });
      await readOnlyDialog.getByRole("combobox", { name: "移動先のページを検索" }).fill(">");
      await expect(
        readOnlyDialog.getByRole("option", { name: "Markdownを書き出す", exact: true }),
      ).toBeVisible();
      await expect(
        readOnlyDialog.getByRole("option", { name: "新しいページを作成", exact: true }),
      ).toHaveCount(0);
      await checkAccessibility(page);

      await page.goto(storyUrl("pages-quickopendialog--uncached-bodies", theme));
      await page.getByRole("button", { name: "ページへ移動を開く", exact: true }).click();
      await expect(
        page
          .getByRole("dialog", { name: "ページへ移動" })
          .getByText("未取得のページ本文（2件）はタイトルとタグのみ検索対象です"),
      ).toBeVisible();
      await checkAccessibility(page);

      await page.goto(storyUrl("pages-quickopendialog--long-japanese", theme));
      await page.getByRole("button", { name: "ページへ移動を開く", exact: true }).click();
      await expect(
        page
          .getByRole("dialog", { name: "ページへ移動" })
          .getByText(
            "長い日本語のページタイトルがダイアログ一覧や選択状態で途切れずに折り返して読めることの確認用サンプル",
            { exact: true },
          ),
      ).toBeVisible();
      await checkAccessibility(page);

      await page.goto(storyUrl("pages-quickopendialog--empty", theme));
      await page.getByRole("button", { name: "ページへ移動を開く", exact: true }).click();
      await expect(page.getByRole("status", { name: "検索結果" })).toHaveText("ページがありません");
      await checkAccessibility(page);

      if (viewport.width === 390) {
        await page.goto(storyUrl("pages-quickopendialog--compact-scrollable-list", theme));
        await page.evaluate(() => {
          const root = document.documentElement.style;
          root.setProperty("--vv-top", "30px");
          root.setProperty("--vv-left", "0px");
          root.setProperty("--vv-width", "390px");
          root.setProperty("--vv-height", "340px");
          root.setProperty("--vv-center-x", "195px");
          root.setProperty("--vv-center-y", "200px");
          root.setProperty("--safe-area-top", "12px");
          root.setProperty("--safe-area-bottom", "10px");
        });
        await page.getByRole("button", { name: "ページへ移動を開く", exact: true }).click();
        const compactQuickOpen = page.getByRole("dialog", { name: "ページへ移動" });
        await expect(compactQuickOpen).toBeVisible();
        const fitsQuickOpen = await compactQuickOpen.evaluate((el) => {
          const rect = el.getBoundingClientRect();
          const list = el.querySelector('[role="listbox"]');
          return (
            rect.top >= 30 + 12 &&
            rect.bottom <= 30 + 340 - 10 + 1 &&
            list instanceof HTMLElement &&
            list.scrollHeight > list.clientHeight
          );
        });
        expect(fitsQuickOpen).toBe(true);
        await checkAccessibility(page);
      }
    });
  }
}

for (const viewport of [
  { width: 1280, height: 900 },
  { width: 390, height: 844 },
]) {
  for (const theme of ["light", "dark"] as const) {
    test(`document search bar supports keyboard, IME, and contrast: ${viewport.width} ${theme}`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport);
      await page.goto(storyUrl("editor-documentsearchbar--default", theme));
      const bar = page.getByTestId("document-search");
      await expect(bar).toBeVisible();
      await expect(bar).toHaveAttribute("data-search-total", "4");
      await expect(bar).toHaveAttribute("data-search-index", "1");
      if (theme === "dark") {
        const { paper } = await themeColors(page.locator(".story-canvas"));
        await checkControlContrast(bar, paper, "borderTopColor");
      }
      await checkAccessibility(page);

      const input = page.getByRole("searchbox", { name: "ページ内を検索" });
      await input.focus();
      await page.keyboard.press("Enter");
      await expect(bar).toHaveAttribute("data-search-index", "2");
      await page.keyboard.press("Shift+Enter");
      await expect(bar).toHaveAttribute("data-search-index", "1");

      await page.goto(storyUrl("editor-documentsearchbar--no-matches", theme));
      await expect(page.getByRole("status", { name: "ページ内検索結果" })).toHaveText("一致なし");
      await expect(page.getByRole("button", { name: "次の一致へ" })).toBeDisabled();
      await checkAccessibility(page);
    });

    test(`document outline panel supports active selection, empty state, and contrast: ${viewport.width} ${theme}`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport);
      const story =
        viewport.width === 390
          ? "editor-documentoutline--floating"
          : "editor-documentoutline--default";
      await page.goto(storyUrl(story, theme));
      const panel = page.getByTestId("document-outline");
      await expect(panel).toBeVisible();
      if (viewport.width === 390 && theme === "dark") {
        const { paper } = await themeColors(page.locator(".story-canvas"));
        await checkControlContrast(panel, paper, "borderTopColor");
      }
      const nextHeading = panel.getByRole("button", { name: "検証と運用チェック（見出し2）" });
      await nextHeading.click();
      await expect(nextHeading).toHaveAttribute("aria-current", "location");
      await checkAccessibility(page);

      await page.goto(storyUrl("editor-documentoutline--long-japanese", theme));
      await expect(page.getByTestId("document-outline")).toBeVisible();
      await expect(
        page.getByRole("button", { name: "同じ名前の見出し（見出し3・2）", exact: true }),
      ).toBeVisible();
      await checkAccessibility(page);

      await page.goto(storyUrl("editor-documentoutline--empty", theme));
      await expect(page.getByText("見出し（H1〜H3）がありません", { exact: true })).toBeVisible();
      await checkAccessibility(page);
    });

    test(`page template starter supports selection, long Japanese wrap, and dark contrast: ${viewport.width} ${theme}`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport);
      await page.goto(storyUrl("editor-pagetemplatestarter--default", theme));
      const starter = page.getByTestId("page-template-starter");
      await expect(starter).toBeVisible();
      const meeting = starter.getByRole("button", { name: "議事録テンプレート", exact: true });
      await expect(meeting).toBeVisible();
      if (theme === "dark") {
        const { paper } = await themeColors(page.locator(".story-canvas"));
        await checkControlContrast(meeting, paper, "borderTopColor");
        await meeting.focus();
        await expect(meeting).toHaveCSS("outline-style", "solid");
        await checkControlContrast(meeting, paper, "outlineColor");
      }
      await checkAccessibility(page);
      await meeting.click();
      await expect(page.getByText("選択したテンプレート: 議事録", { exact: true })).toBeVisible();

      await page.goto(storyUrl("editor-pagetemplatestarter--long-japanese", theme));
      await expect(page.getByTestId("page-template-starter")).toBeVisible();
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1),
      ).toBe(true);
      await checkAccessibility(page);
    });
  }
}

test("nested menu renders and supports keyboard traversal in Storybook", async ({ page }) => {
  await page.goto(storyUrl("primitives-nestedmenu--default", "light"));
  const trigger = page.getByRole("button", { name: "操作メニューを開く", exact: true });
  await trigger.click();
  await expect(page.getByRole("menuitem", { name: "ブロック色", exact: true })).toBeVisible();
  await checkAccessibility(page);
  await page.keyboard.press("Escape");
  await expect(trigger).toBeFocused();
});

test.describe("member mention touch targets", () => {
  test.use({ viewport: { width: 320, height: 640 }, hasTouch: true });
  for (const theme of ["light", "dark"] as const) {
    test(`member mentions at 320px: ${theme}`, async ({ page }) => {
      await page.goto(storyUrl("editor-mentionmenu--members", theme));
      const list = page.getByRole("listbox", { name: "メンション候補" });
      const member = list.getByRole("option", { name: /山田 太郎.*閲覧のみ/ });
      await expect(member).toBeVisible({ timeout: 20000 });
      const box = await member.boundingBox();
      expect(box?.height).toBeGreaterThanOrEqual(44);
      expect(await list.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
      await member.tap();
      await expect(member).toHaveAttribute("aria-selected", "true");
      await checkAccessibility(page);
    });
  }
});

for (const theme of ["light", "dark"] as const) {
  test(`editor toolbar, colors, link states, and file panel render accessibly: ${theme}`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 900 });

    // Desktop formatting toolbar + color picker dropdown
    await page.goto(storyUrl("editor-toolbar--desktop-formatting", theme));
    const toolbar = page.getByTestId("story-desktop-toolbar");
    await expect(toolbar.getByRole("button", { name: "太字", exact: true })).toBeVisible();
    const colorBtn = toolbar.getByRole("button", { name: "色", exact: true });
    await colorBtn.click();
    await expect(page.locator(".bn-color-picker-dropdown")).toBeVisible();
    await checkAccessibility(page);
    await page.keyboard.press("Escape");

    // Link toolbar states (safe external, internal, unsafe disabled)
    await page.goto(storyUrl("editor-toolbar--link-toolbar-states", theme));
    const externalLink = page
      .getByTestId("link-toolbar-external")
      .getByRole("link", { name: "新しいタブでリンクを開く", exact: true });
    await expect(externalLink).toHaveAttribute("href", "https://example.org/docs");
    await expect(externalLink).toHaveAttribute("rel", "noopener noreferrer");
    const internalLink = page
      .getByTestId("link-toolbar-internal")
      .getByRole("link", { name: "リンクを開く", exact: true });
    await expect(internalLink).not.toHaveAttribute("target");
    const unsafeGroup = page.getByTestId("link-toolbar-unsafe");
    await expect(unsafeGroup.getByRole("link")).toHaveCount(0);
    await expect(
      unsafeGroup.getByRole("button", { name: "新しいタブでリンクを開く", exact: true }),
    ).toBeDisabled();
    await expect(
      unsafeGroup.getByRole("button", { name: "URLをコピー", exact: true }),
    ).toBeDisabled();
    await checkAccessibility(page);

    // Read-only link viewer toolbar appears on link focus
    await page.goto(storyUrl("editor-toolbar--read-only-link-viewer", theme));
    const roAnchor = page.getByRole("link", { name: "外部ドキュメント", exact: true });
    await roAnchor.focus();
    await expect(
      page.getByRole("link", { name: "新しいタブでリンクを開く", exact: true }),
    ).toBeVisible();
    await checkAccessibility(page);

    // File upload panel (image & file) has no external URL embed tab
    for (const story of [
      "editor-fileandmedia--upload-panel-image",
      "editor-fileandmedia--upload-panel-file",
    ]) {
      await page.goto(storyUrl(story, theme));
      const panel = page.getByTestId("story-file-panel");
      await expect(panel.locator(".bn-panel")).toBeVisible();
      await expect(panel.getByRole("tab", { name: "埋め込み" })).toHaveCount(0);
      await expect(panel.getByText("カメラで撮影", { exact: true })).toBeVisible();
      await checkAccessibility(page);
    }

    // Blocked external media triggers zero external network fetches
    const externalRequests: string[] = [];
    const listener = (req: { url: () => string }) => {
      if (req.url().includes("external-tracker.invalid")) externalRequests.push(req.url());
    };
    page.on("request", listener);
    try {
      await page.goto(storyUrl("editor-fileandmedia--media-and-blocked-external", theme));
      await expect(page.getByRole("img", { name: "sample-local.png", exact: true })).toBeVisible();
      await expect(page.locator(".bn-attachment-blocked")).toContainText(
        "外部URLの自動読み込みは無効です",
      );
      await expect(page.locator(".bn-file-badge")).toHaveText("外部URL無効");
      await checkAccessibility(page);
      expect(externalRequests).toEqual([]);
    } finally {
      page.off("request", listener);
    }

    // Attachment status bar states (running + partial failure + offline)
    await page.goto(storyUrl("editor-fileandmedia--attachment-status-states", theme));
    const bars = page.getByTestId("attachment-status-bar");
    await expect(bars).toHaveCount(2);
    await expect(bars.nth(0)).toContainText("添付を処理中");
    await expect(bars.nth(1)).toContainText("1件を添付、2件が失敗しました");
    await checkAccessibility(page);

    // Rich blocks editable, Viewer read-only, and Table editing
    await page.goto(storyUrl("editor-blockandtable--rich-blocks-editable", theme));
    await expect(page.locator("aside.bn-callout")).toBeVisible();
    await expect(page.locator(".bn-math-block math")).toBeVisible();
    await checkAccessibility(page);

    await page.goto(storyUrl("editor-blockandtable--viewer-read-only", theme));
    await expect(page.locator(".bn-editor")).toHaveAttribute("contenteditable", "false");
    await checkAccessibility(page);

    await page.goto(storyUrl("editor-blockandtable--table-editable", theme));
    await expect(page.locator(".bn-editor table")).toBeVisible();
    await checkAccessibility(page);
  });
}

test.describe("editor mobile narrow width stories", () => {
  test.use({ viewport: { width: 320, height: 844 }, hasTouch: true, isMobile: true });

  for (const theme of ["light", "dark"] as const) {
    test(`compact mobile block menu and table fit within 320px: ${theme}`, async ({ page }) => {
      await page.goto(storyUrl("editor-toolbar--compact-mobile-menu", theme));
      const moreBtn = page.getByRole("button", { name: "ブロック操作・その他の装飾", exact: true });
      await expect(moreBtn).toBeVisible();
      const btnBox = await moreBtn.boundingBox();
      expect(btnBox?.height ?? 0).toBeGreaterThanOrEqual(43.5);
      await moreBtn.tap();
      const menu = page.getByRole("menu");
      await expect(menu).toBeVisible();
      await expect(menu.getByRole("menuitem", { name: "種類を変更", exact: true })).toBeVisible();
      await expect(menu.getByRole("menuitem", { name: "複製", exact: true })).toBeVisible();
      expect(
        await menu.evaluate((el) => {
          const rect = el.getBoundingClientRect();
          return rect.left >= 0 && rect.right <= window.innerWidth + 1;
        }),
      ).toBe(true);
      await checkAccessibility(page);

      await page.goto(storyUrl("editor-blockandtable--table-editable", theme));
      const table = page.locator(".bn-editor table");
      await expect(table).toBeVisible();
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1),
      ).toBe(true);
      await checkAccessibility(page);

      await page.goto(storyUrl("editor-pagetemplatestarter--default", theme));
      const templateBtn = page.getByRole("button", { name: "議事録テンプレート", exact: true });
      await expect(templateBtn).toBeVisible();
      const templateBox = await templateBtn.boundingBox();
      expect(templateBox?.height ?? 0).toBeGreaterThanOrEqual(43.5);
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1),
      ).toBe(true);
      await checkAccessibility(page);
    });
  }
});

import { expect, test } from "@playwright/test";
import { createVault, unlockPasskey } from "../fixtures/browser/veylo.fixture";

for (const touch of [false, true]) {
  test.describe(touch ? "セキュリティアイコン（タッチ）" : "セキュリティアイコン（マウス）", () => {
    test.use({ hasTouch: touch, viewport: touch ? { width: 390, height: 844 } : undefined });
    test("説明を表示し、操作を終えたら閉じる", async ({ page }) => {
      await createVault(page);
      for (const [region, label] of [
        ['[data-testid="breadcrumbs"]', "プライベート"],
        ...(!touch ? ([['[data-testid="sidebar-section-title"]', "プライベート"]] as const) : []),
      ] as const) {
        const icon = page.locator(region).getByRole("button", { name: label, exact: true });
        const tooltip = page.getByRole("tooltip", { name: label, exact: true });
        await expect(icon).toBeVisible();
        await expect(icon).toHaveText("");
        await expect(tooltip).toBeHidden();
        if (touch) await icon.tap();
        else await icon.hover();
        await expect(tooltip).toHaveText(label);
        await expect(tooltip).toBeVisible();
        if (touch) await page.locator('[data-testid="document-rule"]').tap();
        else await page.mouse.move(0, 0);
        await expect(tooltip).toBeHidden();
        if (!touch) {
          await icon.focus();
          await page.keyboard.press("Shift+Tab");
          await page.keyboard.press("Tab");
          await expect(tooltip).toHaveText(label);
          await page.keyboard.press("Escape");
          await expect(tooltip).toBeHidden();
          await icon.blur();
        }
      }
    });
  });
}
for (const blockColor of [true, false]) {
  test(`${blockColor ? "ブロック" : "文字選択"}の文字色・背景色を反映し、改行後と再読込後も保持する`, async ({
    page,
  }) => {
    await createVault(page);
    await page.getByRole("button", { name: "ページを追加", exact: true }).click();
    const title = page.getByLabel("ページタイトル");
    await expect(title).toHaveValue("無題のページ");
    await title.fill("色の保持");
    const editor = page.locator(".bn-editor");
    const paragraphs = editor.locator(".bn-inline-content");
    await paragraphs.first().click();
    await page.keyboard.type("first line");
    if (!blockColor) await page.keyboard.press("ControlOrMeta+a");
    for (const [attribute, color] of [
      ["data-text-color", "red"],
      ["data-background-color", "yellow"],
    ]) {
      if (blockColor) {
        await paragraphs.first().hover();
        await page.getByRole("button", { name: "ブロックメニュー", exact: true }).click();
        await page.getByRole("menuitem", { name: "色を変更", exact: true }).hover();
      } else {
        await page.getByRole("button", { name: "色", exact: true }).click();
      }
      await page
        .getByRole("menuitem")
        .filter({ has: page.locator(`[${attribute}="${color}"]`) })
        .click();
    }
    const text = (index: number) =>
      blockColor
        ? paragraphs.nth(index)
        : paragraphs.nth(index).locator('[data-style-type="textColor"]').first();
    const background = (index: number) =>
      blockColor
        ? paragraphs.nth(index).locator("..")
        : paragraphs.nth(index).locator('[data-style-type="backgroundColor"]').first();
    await expect(text(0)).toHaveCSS("color", "rgb(185, 28, 28)");
    await expect(background(0)).toHaveCSS("background-color", "rgb(254, 252, 232)");
    await paragraphs.first().click();
    await page.keyboard.press("ControlOrMeta+a");
    const toolbar = page.locator(".bn-formatting-toolbar");
    await expect(toolbar).toBeVisible();
    await page.keyboard.press("ArrowRight");
    await expect(toolbar).toBeHidden();
    await page.keyboard.press("Enter");
    await page.keyboard.type("second line");
    await expect(paragraphs.first()).toHaveText("first line");
    await expect(paragraphs.nth(1)).toHaveText("second line");
    await page.keyboard.press("Enter");
    await page.keyboard.press("Enter");
    await page.keyboard.type("after blank line");
    await expect(paragraphs.nth(3)).toHaveText("after blank line");
    await page.keyboard.press("Shift+Enter");
    await page.keyboard.type("soft break");
    await expect(paragraphs).toHaveCount(4);
    await expect(paragraphs.nth(3)).toContainText("soft break");
    for (const index of [0, 1, 3]) {
      await expect(text(index)).toHaveCSS("color", "rgb(185, 28, 28)");
      await expect(background(index)).toHaveCSS("background-color", "rgb(254, 252, 232)");
    }
    await page.getByRole("button", { name: "ロック", exact: true }).click();
    // Locking drains pending local writes before the locked screen is rendered.
    await expect(
      page.getByRole("heading", { name: "保管庫のロックを解除", exact: true }),
    ).toBeVisible();
    await page.reload();
    await unlockPasskey(page);
    await page
      .getByRole("navigation", { name: "ページ一覧" })
      .getByRole("button", { name: /色の保持/ })
      .click();
    await expect(paragraphs).toHaveCount(4);
    await expect(paragraphs.first()).toHaveText("first line");
    await expect(paragraphs.nth(1)).toHaveText("second line");
    await expect(paragraphs.nth(2)).toHaveText("");
    await expect(paragraphs.nth(3)).toContainText("after blank line");
    await expect(paragraphs.nth(3)).toContainText("soft break");
    for (const index of [0, 1, 3]) {
      await expect(text(index)).toHaveCSS("color", "rgb(185, 28, 28)");
      await expect(background(index)).toHaveCSS("background-color", "rgb(254, 252, 232)");
    }
    await page.getByRole("button", { name: "テーマ切り替え", exact: true }).click();
    for (const index of [0, 1, 3]) {
      await expect(text(index)).toHaveCSS("color", "rgb(252, 165, 165)");
      await expect(background(index)).toHaveCSS("background-color", "rgb(53, 46, 21)");
    }
  });
}

for (const colorScheme of ["light", "dark"] as const) {
  test.describe(`初期テーマ適用と再読込 (OS: ${colorScheme})`, () => {
    test.use({ colorScheme });

    for (const savedTheme of [null, "light", "dark"] as const) {
      const expectedMode = savedTheme === "dark" ? "dark" : "light";
      const expectedThemeColor = expectedMode === "dark" ? "#0d0d0d" : "#f8faff";
      const expectedStatusBarStyle = expectedMode === "dark" ? "black" : "default";

      test(`保存済みテーマ=${savedTheme ?? "未設定"} で hydration 警告やちらつきなく ${expectedMode} を維持する`, async ({
        page,
      }) => {
        const consoleErrors: string[] = [];
        const pageErrors: string[] = [];
        page.on("console", (msg) => {
          if (msg.type() !== "error" && msg.type() !== "warning") return;
          const text = msg.text();
          if (text.includes("401 (Unauthorized)")) return;
          consoleErrors.push(text);
        });
        page.on("pageerror", (error) => {
          pageErrors.push(error.message);
        });

        await page.addInitScript((theme) => {
          if (theme === null) localStorage.removeItem("veylo-theme");
          else localStorage.setItem("veylo-theme", theme);

          const modes: string[] = [];
          (window as Window & { observedDataModes?: string[] }).observedDataModes = modes;
          const observer = new MutationObserver((records) => {
            for (const record of records) {
              if (record.target === document.documentElement) {
                const mode = document.documentElement.getAttribute("data-mode");
                if (mode !== null) modes.push(mode);
              }
            }
          });
          observer.observe(document, {
            attributes: true,
            attributeFilter: ["data-mode"],
            subtree: true,
          });
        }, savedTheme);

        for (const phase of ["initial", "reload"] as const) {
          if (phase === "initial") await page.goto("/");
          else await page.reload();

          await expect(
            page.getByRole("heading", { name: "Veylo を使い始める", exact: true }),
          ).toBeVisible();
          await expect(page.locator("html")).toHaveAttribute("data-mode", expectedMode);
          await expect(page.locator('meta[name="theme-color"]')).toHaveCount(1);
          await expect(page.locator('meta[name="theme-color"]')).toHaveAttribute(
            "content",
            expectedThemeColor,
          );
          await expect(
            page.locator('meta[name="apple-mobile-web-app-status-bar-style"]'),
          ).toHaveCount(1);
          await expect(
            page.locator('meta[name="apple-mobile-web-app-status-bar-style"]'),
          ).toHaveAttribute("content", expectedStatusBarStyle);

          if (expectedMode === "dark") {
            const observedModes = await page.evaluate(
              () => (window as Window & { observedDataModes?: string[] }).observedDataModes ?? [],
            );
            expect(observedModes).toContain("dark");
            expect(observedModes).not.toContain("light");
          }
        }

        expect(pageErrors).toEqual([]);
        expect(consoleErrors).toEqual([]);
      });
    }
  });
}

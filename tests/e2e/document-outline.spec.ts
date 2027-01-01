import { AxeBuilder } from "@axe-core/playwright";
import { expect, test, type Locator, type Page } from "@playwright/test";
import { createVault, registerFixtureHooks } from "../fixtures/browser/veylo.fixture";
import { requireValue } from "../fixtures/required";

registerFixtureHooks();

const HEADING_SCROLL_PADDING_PX = 16;

async function measureOutlineHeadingAnchorTop(heading: Locator): Promise<number | null> {
  return heading.evaluate((element) => {
    const headingId = element.closest("[data-id]")?.getAttribute("data-id");
    if (!headingId) return null;
    const anchor = Array.from(document.querySelectorAll<HTMLElement>("[data-id]")).find(
      (candidate) => candidate.dataset.id === headingId,
    );
    return anchor ? anchor.getBoundingClientRect().top : null;
  });
}

async function waitForHeadingAtScrollTarget(page: Page, heading: Locator, topbar: Locator) {
  const targetDistance = async () => {
    const anchorTop = await measureOutlineHeadingAnchorTop(heading);
    const topbarBox = await topbar.boundingBox();
    if (anchorTop === null || !topbarBox) return Number.POSITIVE_INFINITY;
    const targetTop = topbarBox.y + topbarBox.height + HEADING_SCROLL_PADDING_PX;
    return Math.abs(anchorTop - targetTop);
  };
  await expect.poll(targetDistance).toBeLessThanOrEqual(2);
  await page.evaluate(
    () =>
      new Promise<void>((resolve) => {
        let previousY = window.scrollY;
        let stableFrames = 0;
        const check = () => {
          if (window.scrollY === previousY) {
            stableFrames += 1;
          } else {
            previousY = window.scrollY;
            stableFrames = 0;
          }
          if (stableFrames >= 2) resolve();
          else requestAnimationFrame(check);
        };
        requestAnimationFrame(check);
      }),
  );
  expect(await targetDistance()).toBeLessThanOrEqual(2);
  const topbarBox = requireValue(await topbar.boundingBox());
  const targetTop = topbarBox.y + topbarBox.height + HEADING_SCROLL_PADDING_PX;
  const headingTop = requireValue(await heading.boundingBox()).y;
  expect(headingTop).toBeGreaterThanOrEqual(targetTop);
}

async function populateLongDocumentWithHeadings(page: Page) {
  const editor = page.getByRole("textbox", { name: "ページ本文" });
  await editor.click();

  await page.keyboard.type("# はじめに");
  await page.keyboard.press("Enter");
  for (let index = 0; index < 10; index++) {
    await page.keyboard.type(`導入段落 ${index + 1} — 長文スクロール検証のための本文テキスト。`);
    await page.keyboard.press("Enter");
  }

  await page.keyboard.type("## 設計方針");
  await page.keyboard.press("Enter");
  for (let index = 0; index < 10; index++) {
    await page.keyboard.type(`設計段落 ${index + 1} — 暗号化境界とローカルファースト同期の詳細。`);
    await page.keyboard.press("Enter");
  }

  await page.keyboard.type("### 検証手順");
  await page.keyboard.press("Enter");
  for (let index = 0; index < 20; index++) {
    await page.keyboard.type(`検証段落 ${index + 1} — 動作確認と回帰テストの記録。`);
    await page.keyboard.press("Enter");
  }

  await page.keyboard.type("#### 除外される見出し4");
  await page.keyboard.press("Enter");
  await page.keyboard.type("末尾の本文です。");
}

for (const theme of ["light", "dark"] as const) {
  test.describe(`デスクトップのアウトラインパネル (${theme})`, () => {
    test.use({ viewport: { width: 1280, height: 900 }, colorScheme: theme });

    test("H1〜H3をリアルタイム抽出し、クリックジャンプ・スクロール追従・ロック閲覧・a11yを満たす", async ({
      page,
    }) => {
      await page.addInitScript((mode) => localStorage.setItem("veylo-theme", mode), theme);
      await createVault(page);
      await page.getByRole("button", { name: "ページを追加", exact: true }).click();
      await page.getByLabel("ページタイトル").fill("アウトライン検証ページ");
      await populateLongDocumentWithHeadings(page);

      // Scroll back to top and open the outline panel.
      await page.evaluate(() => window.scrollTo(0, 0));
      const toggle = page.getByRole("button", { name: "アウトライン", exact: true });
      await toggle.click();

      const panel = page.getByTestId("document-outline");
      await expect(panel).toBeVisible();
      await expect(panel).toHaveAttribute("data-mode", "docked");

      // Only H1-H3 appear; H4 is excluded.
      const h1Btn = panel.getByRole("button", { name: "はじめに（見出し1）", exact: true });
      const h2Btn = panel.getByRole("button", { name: "設計方針（見出し2）", exact: true });
      const h3Btn = panel.getByRole("button", { name: "検証手順（見出し3）", exact: true });
      await expect(h1Btn).toBeVisible();
      await expect(h2Btn).toBeVisible();
      await expect(h3Btn).toBeVisible();
      await expect(panel.getByText("除外される見出し4")).toHaveCount(0);
      await expect(h1Btn).toHaveAttribute("aria-current", "location");

      // No horizontal overflow with docked outline open.
      const fitsWidth = await page.evaluate(
        () => document.documentElement.scrollWidth <= window.innerWidth + 1,
      );
      expect(fitsWidth).toBe(true);

      // Axe check while panel is open.
      const a11y = await new AxeBuilder({ page })
        .include('[data-testid="document-outline"]')
        .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
        .analyze();
      expect(a11y.violations).toEqual([]);

      // Click H3 to scroll into view and highlight it.
      await h3Btn.click();
      await expect(h3Btn).toHaveAttribute("aria-current", "location");
      await waitForHeadingAtScrollTarget(
        page,
        page.getByRole("heading", { name: "検証手順", exact: true }),
        page.locator('[data-testid="topbar"]'),
      );
      await expect(h3Btn).toHaveAttribute("aria-current", "location");

      // Manual scroll to H2 updates active heading highlight.
      await page.evaluate(() => {
        const heading = Array.from(document.querySelectorAll("h2")).find((el) =>
          el.textContent.includes("設計方針"),
        );
        if (!heading) throw new Error("Missing H2 heading");
        window.scrollTo({
          top: window.scrollY + heading.getBoundingClientRect().top - 52,
          behavior: "instant",
        });
      });
      await expect(h2Btn).toHaveAttribute("aria-current", "location");

      // Real-time update when editing a heading.
      const h2Heading = page.getByRole("heading", { name: "設計方針", exact: true });
      await h2Heading.click();
      await page.keyboard.press("End");
      await page.keyboard.type("改訂");
      await expect(
        panel.getByRole("button", { name: "設計方針改訂（見出し2）", exact: true }),
      ).toBeVisible();

      // Still usable in read-only locked page.
      await page.evaluate(() => window.scrollTo(0, 0));
      await page.getByRole("button", { name: "ページをロック", exact: true }).click();
      await expect(page.getByTestId("page-lock-badge")).toBeVisible();
      await h3Btn.click();
      await expect(h3Btn).toHaveAttribute("aria-current", "location");

      // Close with button.
      await panel.getByRole("button", { name: "アウトラインを閉じる", exact: true }).click();
      await expect(panel).toBeHidden();
    });
  });
}

test.describe("モバイルのフローティングアウトラインパネル", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test("44px以上のタッチ領域・横溢れなし・見出しタップでジャンプして自動閉鎖する", async ({
    page,
  }) => {
    await createVault(page);
    await page.getByRole("button", { name: "メニュー", exact: true }).tap();
    const sidebar = page.getByRole("dialog", { name: "サイドバー" });
    await expect(sidebar).toBeVisible();
    await sidebar.getByRole("button", { name: "ページを追加", exact: true }).tap();
    await sidebar.getByRole("button", { name: "メニューを閉じる", exact: true }).tap();
    await expect(sidebar).toBeHidden();
    await populateLongDocumentWithHeadings(page);
    await page.evaluate(() => window.scrollTo(0, 0));

    const toggle = page.getByRole("button", { name: "アウトライン", exact: true });
    await toggle.tap();

    const panel = page.getByTestId("document-outline");
    await expect(panel).toBeVisible();
    await expect(panel).toHaveAttribute("data-mode", "floating");

    const h3Btn = panel.getByRole("button", { name: "検証手順（見出し3）", exact: true });
    await expect(h3Btn).toBeVisible();
    const box = await h3Btn.boundingBox();
    expect(box?.height ?? 0).toBeGreaterThanOrEqual(43.5);

    const panelFits = await panel.evaluate((el) => {
      const rect = el.getBoundingClientRect();
      return (
        rect.left >= 0 &&
        rect.right <= window.innerWidth + 1 &&
        document.documentElement.scrollWidth <= window.innerWidth + 1
      );
    });
    expect(panelFits).toBe(true);

    const a11y = await new AxeBuilder({ page })
      .include('[data-testid="document-outline"]')
      .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
      .analyze();
    expect(a11y.violations).toEqual([]);

    await h3Btn.tap();
    await expect(panel).toBeHidden();
    await waitForHeadingAtScrollTarget(
      page,
      page.getByRole("heading", { name: "検証手順", exact: true }),
      page.locator('[data-testid="topbar"]'),
    );
  });
});

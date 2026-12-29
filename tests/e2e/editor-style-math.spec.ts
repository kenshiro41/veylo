import { expect, test } from "@playwright/test";
import { openSample } from "./editor-style.fixture";

for (const theme of ["light", "dark"] as const) {
  test.describe(`数式ブロック・インライン数式 (${theme})`, () => {
    test("スラッシュメニューからブロック数式とインライン数式を挿入・編集できる", async ({
      page,
    }) => {
      await page.addInitScript((mode) => localStorage.setItem("veylo-theme", mode), theme);
      await openSample(page);
      const editor = page.getByLabel("ページ本文");
      const last = editor.getByText("最後の段落", { exact: true });
      await last.click();
      await page.keyboard.press("End");
      await page.keyboard.press("Enter");

      await page.keyboard.type("/数式ブロック");
      const slashMenu = page.getByRole("listbox", { name: "ブロックを挿入", exact: true });
      await expect(slashMenu).toBeVisible();
      await slashMenu.getByRole("option", { name: "数式ブロック" }).click();

      const mathInput = editor.getByLabel("LaTeX 数式");
      await expect(mathInput).toBeVisible();
      await mathInput.fill("\\int_0^\\infty e^{-x^2} dx = \\frac{\\sqrt{\\pi}}{2}");
      await editor.getByRole("button", { name: "完了", exact: true }).click();

      const mathBlock = editor.locator("figure.bn-math-block").first();
      await expect(mathBlock.locator("math")).toBeVisible();

      // Insert inline math via slash menu.
      await last.click();
      await page.keyboard.press("End");
      await page.keyboard.type(" /インライン数式");
      await expect(slashMenu).toBeVisible();
      await slashMenu.getByRole("option", { name: "インライン数式" }).click();

      const popover = page.getByTestId("inline-math-popover");
      await expect(popover).toBeVisible();
      await popover.getByLabel("インライン LaTeX 数式").fill("E = mc^2");
      await popover.getByRole("button", { name: "挿入", exact: true }).click();

      const inlineMath = editor.locator("span.bn-inline-math").first();
      await expect(inlineMath.locator("math")).toBeVisible();
    });
  });
}

test.describe("モバイルの数式タッチ領域と横溢れ防止", () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

  test("モバイル追加ドックから挿入でき、44pxタッチ領域と長式でのページ横溢れなしを満たす", async ({
    page,
  }) => {
    await openSample(page);
    const editor = page.getByLabel("ページ本文");
    await editor.getByText("最後の段落", { exact: true }).tap();
    const dock = page.getByRole("region", { name: "モバイル編集ツールバー", exact: true });
    await expect(dock).toBeVisible();

    await dock.getByRole("button", { name: "ブロックを追加", exact: true }).tap();
    const insertMenu = page.getByRole("listbox", { name: "ブロックを挿入", exact: true });
    await insertMenu.getByRole("option", { name: "数式ブロック" }).tap();

    const mathInput = editor.getByLabel("LaTeX 数式");
    await expect(mathInput).toBeVisible();
    await mathInput.fill(
      "\\sum_{k=1}^{n} k^3 = \\left(\\frac{n(n+1)}{2}\\right)^2 = \\frac{n^4 + 2n^3 + n^2}{4}",
    );
    const doneBtn = editor.getByRole("button", { name: "完了", exact: true });
    const doneBox = await doneBtn.boundingBox();
    expect(doneBox?.height ?? 0).toBeGreaterThanOrEqual(43.5);
    await doneBtn.tap();

    const displayBtn = editor.locator("figure.bn-math-block .bn-math-display").first();
    await expect(displayBtn.locator("math")).toBeVisible();
    const displayBox = await displayBtn.boundingBox();
    expect(displayBox?.height ?? 0).toBeGreaterThanOrEqual(43.5);

    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    expect(overflow).toBeLessThanOrEqual(1);
  });
});

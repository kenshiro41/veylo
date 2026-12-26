import { expect, test, type Locator } from "@playwright/test";
import { openSample, selectSampleText } from "./editor-style.fixture";

type Box = { x: number; y: number; width: number; height: number };

function overlaps(a: Box, b: Box, tolerance = 1): boolean {
  const overlapX = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
  const overlapY = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
  return overlapX > tolerance && overlapY > tolerance;
}

async function expectTouchTarget(locator: Locator, label: string): Promise<Box> {
  await expect(locator, `${label} が表示される`).toBeVisible();
  const box = await locator.boundingBox();
  if (!box) throw new Error(`Missing bounding box for ${label}`);
  expect(box.width, `${label} の幅 >= 44px`).toBeGreaterThanOrEqual(43.5);
  expect(box.height, `${label} の高さ >= 44px`).toBeGreaterThanOrEqual(43.5);
  return box;
}

async function expectNoPairwiseOverlap(boxes: readonly Box[], label: string) {
  for (let i = 0; i < boxes.length; i++) {
    for (let j = i + 1; j < boxes.length; j++) {
      expect(overlaps(boxes[i], boxes[j]), `${label}[${i}] と [${j}] が重ならない`).toBe(false);
    }
  }
}

function expectPanAndPinchAllowed(touchAction: string, label: string) {
  const allowsAll =
    touchAction === "manipulation" ||
    touchAction === "auto" ||
    (touchAction.includes("pan-x") &&
      touchAction.includes("pan-y") &&
      touchAction.includes("pinch-zoom"));
  expect(
    allowsAll,
    `${label} の touch-action (${touchAction}) が縦横スクロールとピンチを許可する`,
  ).toBe(true);
}

for (const viewport of [
  { width: 320, height: 844 },
  { width: 390, height: 844 },
] as const) {
  for (const theme of ["light", "dark"] as const) {
    test.describe(`タッチ領域44px・非重複 (${viewport.width}px / ${theme})`, () => {
      test.use({ viewport, isMobile: true, hasTouch: true });

      test("チェックリスト・トグル・コード言語・表・画像・ツールバー・メニューが44px基準を満たす", async ({
        page,
      }) => {
        await page.addInitScript((mode) => localStorage.setItem("veylo-theme", mode), theme);
        await openSample(page);
        const editor = page.getByLabel("ページ本文");

        // 1. Checklists (consecutive items must not overlap vertically)
        const checkboxes = editor.locator('input[type="checkbox"]');
        const checkCount = await checkboxes.count();
        expect(checkCount).toBeGreaterThanOrEqual(2);
        const checkBoxes: Box[] = [];
        for (let i = 0; i < checkCount; i++) {
          const cb = checkboxes.nth(i);
          await cb.scrollIntoViewIfNeeded();
          checkBoxes.push(await expectTouchTarget(cb, `checkbox[${i}]`));
        }
        await expectNoPairwiseOverlap(checkBoxes, "checkbox");

        // 2. Toggle button & add-block button
        const toggleBtn = editor.locator(".bn-toggle-button").first();
        await toggleBtn.scrollIntoViewIfNeeded();
        await expectTouchTarget(toggleBtn, "toggle button");
        const toggleAddBtn = editor.locator(".bn-toggle-add-block-button").first();
        if ((await toggleAddBtn.count()) > 0 && (await toggleAddBtn.isVisible())) {
          await expectTouchTarget(toggleAddBtn, "toggle add button");
        }

        // 3. Code block header controls (44px, non-overlapping) & touch-action
        const codeBlock = editor.locator('[data-content-type="codeBlock"]').first();
        await codeBlock.scrollIntoViewIfNeeded();
        const langTrigger = codeBlock.locator(".bn-code-lang-trigger");
        const wrapBtn = codeBlock.locator(".bn-code-wrap-btn");
        const copyBtn = codeBlock.locator(".bn-code-copy-btn");
        const langBox = await expectTouchTarget(langTrigger, "code language trigger");
        const wrapBox = await expectTouchTarget(wrapBtn, "code wrap button");
        const copyBox = await expectTouchTarget(copyBtn, "code copy button");
        await expectNoPairwiseOverlap([langBox, wrapBox, copyBox], "code block header controls");
        const preCodeBox = await codeBlock.locator("pre > code").boundingBox();
        if (preCodeBox) {
          for (const [box, label] of [
            [langBox, "言語選択"],
            [wrapBox, "折り返しボタン"],
            [copyBox, "コピーボタン"],
          ] as const) {
            expect(overlaps(box, preCodeBox), `${label}とコード本文が重ならない`).toBe(false);
          }
        }
        const preTouchAction = await codeBlock
          .locator("pre")
          .evaluate((el) => getComputedStyle(el).touchAction);
        expectPanAndPinchAllowed(preTouchAction, "code block pre");

        // 4. Table wrapper touch-action & table handles/extend buttons when cell is tapped
        const tableWrapper = editor.locator('[data-content-type="table"] .tableWrapper').first();
        await tableWrapper.scrollIntoViewIfNeeded();
        const tableTouchAction = await tableWrapper.evaluate(
          (el) => getComputedStyle(el).touchAction,
        );
        expectPanAndPinchAllowed(tableTouchAction, "table wrapper");
        await tableWrapper.locator("td").first().tap();
        const tableDock = page.getByRole("region", { name: "モバイル編集ツールバー", exact: true });
        await expect(tableDock).toBeVisible();
        const addRowBox = await expectTouchTarget(
          tableDock.getByRole("button", { name: "下に行を追加", exact: true }),
          "table dock add row button",
        );
        const addColBox = await expectTouchTarget(
          tableDock.getByRole("button", { name: "右に列を追加", exact: true }),
          "table dock add col button",
        );
        const tableMoreBox = await expectTouchTarget(
          tableDock.getByRole("button", { name: "ブロック操作・その他の装飾", exact: true }),
          "table dock more button",
        );
        await expectNoPairwiseOverlap([addRowBox, addColBox, tableMoreBox], "table dock buttons");
        const visibleTableHandles = page.locator(
          ".bn-table-handle:visible, .bn-table-cell-handle:visible",
        );
        const handleCount = await visibleTableHandles.count();
        for (let i = 0; i < handleCount; i++) {
          await expectTouchTarget(visibleTableHandles.nth(i), `table handle[${i}]`);
        }
        const extendRows = page.locator(".bn-extend-button-add-remove-rows:visible");
        if ((await extendRows.count()) > 0) {
          const box = await extendRows.first().boundingBox();
          expect(box?.height ?? 0, "行拡張ボタンの高さ >= 44px").toBeGreaterThanOrEqual(43.5);
        }
        const extendCols = page.locator(".bn-extend-button-add-remove-columns:visible");
        if ((await extendCols.count()) > 0) {
          const box = await extendCols.first().boundingBox();
          expect(box?.width ?? 0, "列拡張ボタンの幅 >= 44px").toBeGreaterThanOrEqual(43.5);
        }

        // 5. Image resize handle visible without hover when selected + non-drag width presets
        const image = editor.locator(".bn-visual-media").first();
        await image.scrollIntoViewIfNeeded();
        await image.tap();
        const resizeHandle = editor.locator(".bn-resize-handle").first();
        await expectTouchTarget(resizeHandle, "image resize handle");
        const widthBefore = (await image.boundingBox())?.width ?? 0;

        await page
          .getByRole("button", { name: "ブロック操作・その他の装飾", exact: true })
          .first()
          .tap();
        const blockMenu = page.getByRole("menu");
        await expect(blockMenu).toBeVisible();
        await blockMenu.getByRole("menuitem", { name: "表示幅", exact: true }).tap();
        const smallOption = blockMenu.getByRole("menuitem", { name: "小 (50%)", exact: true });
        await expectTouchTarget(smallOption, "media width preset option");
        await smallOption.tap();
        await expect
          .poll(async () => (await image.boundingBox())?.width ?? Number.POSITIVE_INFINITY)
          .toBeLessThan(widthBefore - 20);

        // 6. Compact bottom dock buttons (44px, pairwise non-overlapping)
        await editor.getByText("最後の段落", { exact: true }).tap();
        const dock = page.getByRole("region", { name: "モバイル編集ツールバー", exact: true });
        await expect(dock).toBeVisible();
        const dockButtons = dock.locator("button:visible");
        const dockCount = await dockButtons.count();
        const dockBoxes: Box[] = [];
        for (let i = 0; i < dockCount; i++) {
          dockBoxes.push(await expectTouchTarget(dockButtons.nth(i), `dock button[${i}]`));
        }
        await expectNoPairwiseOverlap(dockBoxes, "dock button");

        // 7. Insert menu + emoji picker items (44px)
        await dock.getByRole("button", { name: "ブロックを追加", exact: true }).tap();
        const insertMenu = page.getByRole("listbox", { name: "ブロックを挿入", exact: true });
        await expectTouchTarget(insertMenu.getByRole("option").first(), "insert menu first option");
        await insertMenu.getByRole("option", { name: /^絵文字/ }).tap();
        const emojiOption = page.locator('.bn-insert-emoji-grid [role="option"]').first();
        await expectTouchTarget(emojiOption, "emoji grid option");
        await page.keyboard.press("Escape");

        // 8. Link toolbar actions (44px)
        const link = editor.getByRole("link", { name: "参考リンク", exact: true });
        await link.scrollIntoViewIfNeeded();
        await link.tap();
        const copyUrlBtn = page.getByRole("button", { name: "URLをコピー", exact: true });
        if ((await copyUrlBtn.count()) > 0 && (await copyUrlBtn.isVisible())) {
          await expectTouchTarget(copyUrlBtn, "link toolbar copy button");
        }
        await selectSampleText(page);
        const selectionToolbar = page.locator(".bn-formatting-toolbar:visible").first();
        if ((await selectionToolbar.count()) > 0) {
          await expectTouchTarget(
            selectionToolbar.getByRole("button", { name: "太字", exact: true }),
            "selection bold button",
          );
        }
      });
    });
  }
}

test.describe("forced-colors と reduced-motion の適合", () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

  test("強制カラーモードとモーション低減時に境界とアニメーション無効が適用される", async ({
    page,
  }) => {
    await page.emulateMedia({ forcedColors: "active", reducedMotion: "reduce" });
    await openSample(page);
    const editor = page.getByLabel("ページ本文");
    await editor.getByText("最後の段落", { exact: true }).tap();
    const dockToolbar = page.locator('[data-testid="compact-editor-dock"] .bn-toolbar');
    await expect(dockToolbar).toBeVisible();
    await expect(dockToolbar).toHaveCSS("border-top-style", "solid");
    const checkboxAppearance = await editor
      .locator('input[type="checkbox"]')
      .first()
      .evaluate((el) => getComputedStyle(el).appearance);
    expect(checkboxAppearance).toBe("auto");
    const toggleIconTransition = await editor
      .locator(".bn-toggle-button > svg")
      .first()
      .evaluate((el) => getComputedStyle(el).transitionProperty);
    expect(toggleIconTransition).toBe("none");
  });
});

test.describe("モバイルのトップバー sticky 切替条件", () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

  test("通常高さと初期低画面では sticky を維持し、同一幅での縮小（キーボード表示）中のみ blur・非テキストフォーカスでも static を維持する", async ({
    page,
  }) => {
    await openSample(page);
    const workspace = page.getByTestId("workspace");
    const topbar = page.locator('[data-testid="topbar"]');
    const editor = page.getByLabel("ページ本文");
    const titleInput = page.locator("[data-editor-title]");

    await titleInput.focus();
    await expect(titleInput).toBeFocused();
    await expect(topbar).toHaveCSS("position", "sticky");

    await editor.focus();
    await expect(editor).toBeFocused();
    await expect(topbar).toHaveCSS("position", "sticky");

    await page.setViewportSize({ width: 390, height: 420 });
    await expect(workspace).toHaveAttribute("data-virtual-keyboard", "true");
    await expect(topbar).toHaveCSS("position", "static");

    // Non-text focus and blur keep topbar static while the virtual keyboard stays open
    // to prevent Shift+Tab jumps or iOS Safari blur-before-click coordinate drift.
    const toggleBtn = editor.locator(".bn-toggle-button").first();
    await toggleBtn.focus();
    await expect(toggleBtn).toBeFocused();
    await expect(topbar).toHaveCSS("position", "static");

    const checkbox = editor.locator('input[type="checkbox"]').first();
    await checkbox.focus();
    await expect(checkbox).toBeFocused();
    await expect(topbar).toHaveCSS("position", "static");

    await titleInput.focus();
    await expect(titleInput).toBeFocused();
    await expect(topbar).toHaveCSS("position", "static");

    await titleInput.blur();
    await expect(topbar).toHaveCSS("position", "static");

    await page.setViewportSize({ width: 390, height: 844 });
    await expect(workspace).not.toHaveAttribute("data-virtual-keyboard");
    await expect(topbar).toHaveCSS("position", "sticky");
  });
});

test("デスクトップ (pointer: fine) では既存の24pxチェックボックス密度を維持する", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  await openSample(page);
  const checkbox = page.getByLabel("ページ本文").locator('input[type="checkbox"]').first();
  await expect(checkbox).toBeVisible();
  const box = await checkbox.boundingBox();
  expect(box?.width).toBe(24);
  expect(box?.height).toBe(24);
});

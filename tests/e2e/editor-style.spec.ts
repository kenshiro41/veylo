import type * as VaultModule from "../../apps/web/src/application/vault.client";
import { test, expect, type Page } from "@playwright/test";

async function openSample(page: Page) {
  await page.goto("/");
  const password = "editor appearance test password";
  await page.getByLabel("マスターパスワード", { exact: true }).fill(password);
  await page.getByLabel("マスターパスワード（確認）").fill(password);
  await page.getByRole("button", { name: "保管庫をつくる", exact: true }).click();
  await page.getByRole("button", { name: "安全な場所に保管しました" }).click();
  await expect(page.locator(".bn-editor")).toBeVisible();
  await page.evaluate(async () => {
    const path = "/src/application/vault.client.ts";
    const vault: typeof VaultModule = (await import(path)) as typeof VaultModule;
    const item = vault.useVault.getState().items[0];
    const canvas = document.createElement("canvas");
    canvas.width = 960;
    canvas.height = 240;
    const context = canvas.getContext("2d")!;
    context.fillStyle = "#dbeafe";
    context.fillRect(0, 0, 960, 240);
    const blob = await new Promise<Blob>((resolve) =>
      canvas.toBlob((value) => resolve(value!), "image/png"),
    );
    const image = await vault.uploadAttachment(
      new File([blob], "sample.png", { type: "image/png" }),
      item,
    );
    const file = await vault.uploadAttachment(
      new File(["attachment"], "sample.pdf", { type: "application/pdf" }),
      item,
    );
    await vault.updatePage(item.id, {
      title: "エディタの表示確認",
      blocks: [
        {
          type: "heading",
          props: { level: 1, backgroundColor: "yellow" },
          content: "大きな見出し",
        },
        {
          type: "paragraph",
          props: { backgroundColor: "blue" },
          content: [
            { type: "text", text: "通常の本文。日本語の読みやすさと ", styles: {} },
            { type: "text", text: "太字", styles: { bold: true } },
            { type: "text", text: "・斜体・コード・リンクを確認します。", styles: {} },
            { type: "text", text: " const value = 42; ", styles: { code: true } },
            {
              type: "link",
              href: "https://example.com",
              content: [{ type: "text", text: "参考リンク", styles: {} }],
            },
          ],
        },
        {
          type: "heading",
          props: { level: 2, backgroundColor: "pink" },
          content: "中くらいの見出し",
        },
        {
          type: "bulletListItem",
          props: { backgroundColor: "purple" },
          content: "リストの項目",
          children: [
            {
              type: "bulletListItem",
              content: `子の項目 https://example.com/${"long-path/".repeat(20)}`,
            },
          ],
        },
        {
          type: "numberedListItem",
          props: { backgroundColor: "green" },
          content: "番号付きリスト",
        },
        {
          type: "checkListItem",
          props: { checked: false, backgroundColor: "yellow" },
          content:
            "長いタスクの本文で折り返したときもチェック欄が最初の行の中央に並ぶことを確認します。",
        },
        { type: "checkListItem", props: { checked: true }, content: "完了のタスク" },
        {
          type: "quote",
          props: { backgroundColor: "blue" },
          content: "引用文の読みやすさを確認します。",
        },
        {
          type: "toggleListItem",
          props: { backgroundColor: "orange" },
          content: "詳細を開く。長い見出しが折り返しても、開閉ボタンは最初の行に揃います。",
          children: [{ type: "paragraph", content: "詳細の内容" }],
        },
        { type: "heading", props: { level: 3, backgroundColor: "gray" }, content: "小さな見出し" },
        ...([1, 2, 3] as const).map((level) => ({
          type: "heading" as const,
          props: { level, isToggleable: true, backgroundColor: "yellow" },
          content: "長いトグル見出しが折り返しても、開閉ボタンは最初の行に揃います。",
          children: [{ type: "paragraph" as const, content: "見出しの子ブロック" }],
        })),
        {
          type: "codeBlock",
          props: { language: "javascript" },
          content: `const url = "https://example.com/${"long-path/".repeat(30)}";\nconsole.log(url);`,
        },
        {
          type: "table",
          content: {
            type: "tableContent",
            headerRows: 1,
            rows: [
              {
                cells: ["項目", "ステータス", "説明", "担当", "期日", "備考"].map((text) => [
                  { type: "text", text, styles: {} },
                ]),
              },
              ...Array.from({ length: 3 }, (_, index) => ({
                cells: [
                  `タスク${index + 1}`,
                  "進行中",
                  "長い説明があるセルの折り返し",
                  "田中",
                  "2026-11-12",
                  "メモ",
                ].map((text) => [{ type: "text", text, styles: {} }]),
              })),
            ],
          },
        },
        {
          type: "paragraph",
          props: { backgroundColor: "green" },
          content: `https://example.com/${"long-url-without-spaces-".repeat(20)}`,
        },
        {
          type: "paragraph",
          props: { backgroundColor: "gray" },
          content: [
            {
              type: "text",
              text: `https://example.com/${"long-inline-code/".repeat(20)}`,
              styles: { code: true },
            },
          ],
        },
        {
          type: "paragraph",
          props: { backgroundColor: "blue" },
          content: [
            {
              type: "text",
              text: "背景色付きの文字が複数行に折り返しても、ブロックの内側に収まります。".repeat(
                3,
              ),
              styles: { backgroundColor: "yellow", italic: true },
            },
          ],
        },
        {
          type: "image",
          props: { url: image, name: "sample.png", caption: "画像の説明", previewWidth: 960 },
        },
        { type: "file", props: { url: file, name: `${"長いファイル名".repeat(12)}.pdf` } },
        { type: "divider" },
        { type: "paragraph", content: "最後の段落" },
      ],
    });
  });
  await expect(page.locator('.bn-editor [data-content-type="table"]')).toBeVisible();
  await expect
    .poll(() =>
      page
        .locator(".bn-editor img")
        .evaluate((image: HTMLImageElement) => image.complete && image.naturalWidth > 0),
    )
    .toBe(true);
  await page.locator(".bn-toggle-button").first().click();
  await expect(page.getByText("詳細の内容", { exact: true })).toBeVisible();
}

async function expectTextInsideBlocks(page: Page) {
  const blocks = await page.locator(".bn-editor .bn-block-content").evaluateAll((elements) =>
    elements.flatMap((element) => {
      const inline = element.querySelector<HTMLElement>(":scope > .bn-inline-content");
      if (!inline || !element.getClientRects().length) return [];
      const bounds = element.getBoundingClientRect();
      const range = document.createRange();
      range.selectNodeContents(inline);
      const rects = [...range.getClientRects()];
      const style = getComputedStyle(element);
      const block = element.closest(".bn-block")!;
      const toggle = block.querySelector(".bn-toggle-button")?.getBoundingClientRect();
      return [
        {
          type: element.getAttribute("data-content-type"),
          overflow: Math.max(
            0,
            ...rects.flatMap((rect) => [
              bounds.left - rect.left,
              rect.right - bounds.right,
              bounds.top - rect.top,
              rect.bottom - bounds.bottom,
            ]),
          ),
          padding: Number.parseFloat(style.paddingInlineEnd),
          radius: Number.parseFloat(style.borderTopRightRadius),
          parentRadius: Number.parseFloat(getComputedStyle(block).borderTopRightRadius),
          clipping: [style.overflowX, style.overflowY].some((value) =>
            ["hidden", "clip"].includes(value),
          ),
          toggleDifference:
            toggle &&
            Math.abs((toggle.top + toggle.bottom) / 2 - (rects[0].top + rects[0].bottom) / 2),
        },
      ];
    }),
  );
  expect(blocks.length).toBeGreaterThan(10);
  for (const block of blocks) {
    expect(block.overflow, `${block.type}: 文字と装飾が枠内に収まる`).toBeLessThanOrEqual(1);
    expect(block.padding, `${block.type}: 背景と文字の間の余白`).toBeGreaterThanOrEqual(4);
    expect(block.radius, `${block.type}: ブロックの角丸`).toBeGreaterThan(0);
    expect(block.parentRadius, `${block.type}: 背景全体の角丸`).toBeGreaterThan(0);
    expect(block.clipping, `${block.type}: 文字を切り取らない`).toBe(false);
    if (block.toggleDifference !== undefined)
      expect(block.toggleDifference, "開閉ボタンが最初の行に揃う").toBeLessThan(3);
  }
}

for (const dark of [false, true]) {
  test(`標準ブロックの文字・行間・配色を保ち、コードだけを横スクロールする（${dark ? "ダーク" : "ライト"}）`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1440, height: 1000 });
    await openSample(page);
    if (dark) await page.getByRole("button", { name: "テーマ切り替え", exact: true }).click();
    await expectTextInsideBlocks(page);
    const metrics = await page.locator(".bn-editor").evaluate((editor) => {
      const paragraph = editor.querySelector<HTMLElement>(
        '[data-content-type="paragraph"] .bn-inline-content',
      )!;
      const style = getComputedStyle(paragraph);
      const checkbox = editor.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
      const text = checkbox
        .closest('[data-content-type="checkListItem"]')!
        .querySelector<HTMLElement>(".bn-inline-content")!;
      const range = document.createRange();
      range.selectNodeContents(text);
      const firstLine = range.getClientRects()[0];
      const rect = checkbox.getBoundingClientRect();
      const pre = editor.querySelector("pre")!;
      const cell = editor.querySelector("td")!;
      return {
        font: Number.parseFloat(style.fontSize),
        line: Number.parseFloat(style.lineHeight),
        headings: ["h1", "h2", "h3"].map((tag) =>
          Number.parseFloat(getComputedStyle(editor.querySelector(tag)!).fontSize),
        ),
        checkboxDifference: Math.abs(
          (rect.top + rect.bottom) / 2 - (firstLine.top + firstLine.bottom) / 2,
        ),
        checkboxSquare: Math.abs(rect.width - rect.height),
        codeWrap: getComputedStyle(pre.querySelector("code")!).whiteSpace,
        codeScrollable: pre.scrollWidth > pre.clientWidth,
        border: getComputedStyle(cell).borderTopColor,
        lineColor: getComputedStyle(document.querySelector(".app")!)
          .getPropertyValue("--line")
          .trim(),
      };
    });
    expect(metrics.font).toBeGreaterThanOrEqual(14);
    expect(metrics.line).toBeGreaterThanOrEqual(metrics.font * 1.7);
    expect(metrics.headings[0]).toBeGreaterThan(metrics.headings[1]);
    expect(metrics.headings[1]).toBeGreaterThan(metrics.headings[2]);
    expect(metrics.headings[2]).toBeGreaterThan(metrics.font);
    expect(metrics.checkboxDifference).toBeLessThan(3);
    expect(metrics.checkboxSquare).toBeLessThan(1);
    expect(metrics.codeWrap).toBe("pre");
    expect(metrics.codeScrollable).toBe(true);
    const expectedBorder = await page.evaluate((value) => {
      const element = document.createElement("div");
      element.style.color = value;
      document.body.appendChild(element);
      const color = getComputedStyle(element).color;
      element.remove();
      return color;
    }, metrics.lineColor);
    expect(metrics.border).toBe(expectedBorder);
    await expect(
      page.locator(
        '.bn-editor [data-content-type="checkListItem"][data-checked="true"] .bn-inline-content',
      ),
    ).toHaveCSS("text-decoration-line", "line-through");
    await expect(page.getByRole("link", { name: "参考リンク", exact: true })).toHaveCSS(
      "text-decoration-line",
      "underline",
    );
  });
}

test("ブロックメニューは見出し・複数行・入れ子の本文の上下中央に揃う", async ({ page }) => {
  await openSample(page);
  const menu = page.locator(".bn-side-menu");
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 1000 });
    const blocks = page.locator(".bn-editor .bn-block-content");
    for (let index = 0; index < (await blocks.count()); index++) {
      const block = blocks.nth(index);
      if (!(await block.isVisible())) continue;
      await block.scrollIntoViewIfNeeded();
      await block.hover({ position: { x: 40, y: 10 } });
      await expect(menu).toBeVisible();
      const type = await block.getAttribute("data-content-type");
      await expect
        .poll(
          async () => {
            const content = await block.boundingBox();
            const side = await menu.boundingBox();
            if (!content || !side) return Number.POSITIVE_INFINITY;
            return Math.abs(side.y + side.height / 2 - content.y - content.height / 2);
          },
          { message: `${width}px ${type}: メニューと本文の中心が揃う` },
        )
        .toBeLessThan(1);
    }
  }
  const last = page.getByText("最後の段落", { exact: true });
  await last.hover();
  await page.getByRole("button", { name: "ブロックメニュー", exact: true }).click();
  await page.getByRole("menuitem", { name: "削除", exact: true }).click();
  await expect(last).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "大きな見出し", exact: true })).toHaveCount(1);
});

test("ツールバーと色メニューに不要なスクロールバーを出さず、テーマを継承する", async ({ page }) => {
  await openSample(page);
  for (const dark of [false, true]) {
    if (dark) await page.getByRole("button", { name: "テーマ切り替え", exact: true }).click();
    const paragraph = page
      .locator('.bn-editor [data-content-type="paragraph"] .bn-inline-content')
      .first();
    await paragraph.click();
    await page.keyboard.press("Home");
    await page.keyboard.press("Shift+End");
    const toolbar = page.locator(".bn-formatting-toolbar");
    await expect(toolbar).toBeVisible();
    await expect(toolbar).not.toHaveCSS("overflow-x", "scroll");
    await expect(toolbar).not.toHaveCSS("overflow-y", "scroll");
    expect(await toolbar.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(
      true,
    );
    await page.getByRole("button", { name: "色", exact: true }).click();
    const menu = page.locator(".bn-color-picker-dropdown");
    await expect(menu).toBeVisible();
    await expect(menu).not.toHaveCSS("overflow-x", "scroll");
    expect(await menu.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
    expect(
      await menu.evaluate((element) => {
        element.scrollTop = element.scrollHeight;
        return element.scrollTop;
      }),
    ).toBeGreaterThan(0);
    const surface = await menu.evaluate((element) => {
      const rect = element.getBoundingClientRect();
      return {
        color: getComputedStyle(element).color,
        background: getComputedStyle(element).backgroundColor,
        editorBackground: getComputedStyle(document.querySelector(".bn-editor")!).backgroundColor,
        foreground: [0.2, 0.5, 0.8].every((position) =>
          element.contains(
            document.elementFromPoint(
              rect.left + rect.width / 2,
              rect.top + rect.height * position,
            ),
          ),
        ),
      };
    });
    expect(surface.foreground).toBe(true);
    expect(surface.background).toBe(surface.editorBackground);
    expect(surface.background).not.toBe(surface.color);
    await page.keyboard.press("Escape");
  }
});

for (const width of [320, 390, 768]) {
  test.describe(`画面幅${width}px`, () => {
    test.use({ viewport: { width, height: 844 }, isMobile: width < 760, hasTouch: width < 760 });
    test(`幅${width}pxでも表・画像・挿入メニューが画面を押し広げない`, async ({ page }) => {
      await openSample(page);
      await expectTextInsideBlocks(page);
      await page.getByRole("button", { name: "テーマ切り替え", exact: true }).click();
      await expectTextInsideBlocks(page);
      const bounds = await page.evaluate(() => ({
        width: innerWidth,
        document: document.documentElement.scrollWidth,
      }));
      expect(bounds.document).toBeLessThanOrEqual(bounds.width);
      const paragraph = page
        .locator('.bn-editor [data-content-type="paragraph"] .bn-inline-content')
        .first();
      await paragraph.click();
      await page.keyboard.press("Home");
      await page.keyboard.press("Shift+End");
      const toolbar = page.locator(".bn-formatting-toolbar");
      await expect(toolbar).toBeVisible();
      await expect(toolbar).not.toHaveCSS("overflow-x", "scroll");
      await expect(toolbar).not.toHaveCSS("overflow-y", "scroll");
      await page.getByRole("button", { name: "色", exact: true }).click();
      const colors = page.locator(".bn-color-picker-dropdown");
      await expect(colors).toBeVisible();
      await expect(colors).not.toHaveCSS("overflow-x", "scroll");
      expect(await colors.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(
        true,
      );
      await colors.getByRole("menuitem", { name: "ピンク" }).last().click();
      await expect(
        paragraph.locator('[data-style-type="backgroundColor"][data-value="pink"]').first(),
      ).toBeVisible();
      await page.keyboard.press("Escape");
      const wrapper = page.locator(".bn-editor .tableWrapper");
      expect(
        await wrapper.evaluate((element) => {
          element.scrollLeft = element.scrollWidth;
          return element.scrollLeft;
        }),
      ).toBeGreaterThan(0);
      const image = await page.locator(".bn-editor img").boundingBox();
      expect(image!.x).toBeGreaterThanOrEqual(0);
      expect(image!.x + image!.width).toBeLessThanOrEqual(width);
      const last = page
        .locator('.bn-editor [data-content-type="paragraph"] .bn-inline-content')
        .last();
      await last.click();
      await page.keyboard.press("End");
      await page.keyboard.press("Enter");
      await page.keyboard.type("/");
      const menu = page.getByRole("listbox");
      await expect(menu).toBeVisible();
      await expect(menu).not.toHaveCSS("overflow-x", "scroll");
      expect(await menu.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(
        true,
      );
      const menuBounds = await menu.boundingBox();
      expect(menuBounds!.x).toBeGreaterThanOrEqual(0);
      expect(menuBounds!.x + menuBounds!.width).toBeLessThanOrEqual(width);
      expect(menuBounds!.y).toBeGreaterThanOrEqual(0);
      expect(menuBounds!.y + menuBounds!.height).toBeLessThanOrEqual(844);
      await expect(page.getByRole("option", { name: /^見出し１/ })).toBeVisible();
      await page.keyboard.press("Escape");
    });
  });
}

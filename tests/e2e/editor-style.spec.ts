import { test, expect, type Locator, type Page } from "@playwright/test";
import { unlockWithRecovery } from "../fixtures/browser/veylo.fixture";
import { openSample, selectSampleText } from "./editor-style.fixture";

test("PC のブロックメニューは本文の上下中央に揃い、狭い画面では非表示になる", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  await openSample(page);
  const menu = page.locator(".bn-side-menu");
  const blocks = page.locator(".bn-editor .bn-block-content");
  const verifiedTypes = new Set<string>();
  let checkedBlocks = 0;
  let hiddenToggleChildren = 0;
  for (const block of await blocks.all()) {
    const type = await block.getAttribute("data-content-type");
    if (!(await block.isVisible())) {
      // Collapsed toggle headings hide their child paragraphs until expanded.
      expect(type).toBe("paragraph");
      expect((await block.textContent())?.trim()).toBe("見出しの子ブロック");
      hiddenToggleChildren += 1;
      continue;
    }
    if (!type) throw new Error("Missing data-content-type on visible block");
    // Center the block below the sticky header before entering it. A scroll
    // caused by hover itself can hide the side menu after the pointer arrives.
    await page.mouse.move(0, 0);
    await block.evaluate((element) =>
      element.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" }),
    );
    await expect
      .poll(() =>
        block.evaluate((element) => {
          const { left, top } = element.getBoundingClientRect();
          return element.contains(document.elementFromPoint(left + 40, top + 10));
        }),
      )
      .toBe(true);
    await block.hover({ position: { x: 40, y: 10 } });
    await expect(menu, `${type}: ブロックメニューが表示される`).toBeVisible();
    await expect
      .poll(
        async () => {
          const content = await block.boundingBox();
          const side = await menu.boundingBox();
          if (!content || !side) return Number.POSITIVE_INFINITY;
          return Math.abs(side.y + side.height / 2 - content.y - content.height / 2);
        },
        { message: `${type}: メニューと本文の中心が揃う` },
      )
      .toBeLessThan(1);
    verifiedTypes.add(type);
    checkedBlocks += 1;
  }
  expect(hiddenToggleChildren).toBe(3);
  expect(checkedBlocks).toBeGreaterThanOrEqual(24);
  expect([...verifiedTypes].toSorted()).toEqual([
    "bulletListItem",
    "checkListItem",
    "codeBlock",
    "divider",
    "file",
    "heading",
    "image",
    "numberedListItem",
    "paragraph",
    "quote",
    "table",
    "toggleListItem",
  ]);
  const last = page.getByText("最後の段落", { exact: true });
  await page.setViewportSize({ width: 390, height: 1000 });
  await last.hover();
  await expect(menu).toHaveCount(0);
  await page.setViewportSize({ width: 1440, height: 1000 });
  await last.hover();
  await page.getByRole("button", { name: "ブロックメニュー", exact: true }).click();
  await page.getByRole("menuitem", { name: "削除", exact: true }).click();
  await expect(last).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "大きな見出し", exact: true })).toHaveCount(1);
});

test.describe("スマートフォンのブロック追加", () => {
  test.use({ viewport: { width: 320, height: 844 }, isMobile: true, hasTouch: true });

  test("ツールバーから添付を追加でき、パネルがダークテーマと画面幅に合う", async ({ page }) => {
    await openSample(page);
    await page.getByRole("button", { name: "メニュー", exact: true }).tap();
    await page.getByRole("button", { name: "テーマ切り替え", exact: true }).click();
    await page.getByRole("button", { name: "メニューを閉じる", exact: true }).tap();
    const last = page.getByText("最後の段落", { exact: true });
    await last.tap();
    await page.keyboard.press("End");
    await page.setViewportSize({ width: 320, height: 550 });
    const toolbar = page.locator(".bn-mobile-formatting-toolbar");
    await toolbar.getByRole("button", { name: "ブロックを追加", exact: true }).tap();
    const menu = page.getByRole("listbox");
    for (const title of [/^表/, /^画像/, /^ビデオ/, /^オーディオ/, /^ファイル/]) {
      await expect(menu.getByRole("option", { name: title })).toHaveCount(1);
    }
    await menu.getByRole("option", { name: /^画像/ }).tap();
    const panel = page.locator(".bn-panel");
    await expect(panel).toBeVisible();
    await expect
      .poll(() => panel.evaluate((element) => element.contains(document.activeElement)))
      .toBe(true);
    const editorBackground = "rgb(0, 0, 0)";
    await expect(page.locator(".bn-editor")).toHaveCSS("background-color", editorBackground);
    await expect(panel).toHaveCSS("background-color", editorBackground);
    expect(
      await panel.evaluate((element) => {
        const { left, right } = element.getBoundingClientRect();
        return left >= 0 && right <= innerWidth;
      }),
    ).toBe(true);
    const input = page.getByLabel("画像をアップロード", { exact: true });
    await expect(input).toHaveAttribute("accept", "image/*");
    const picker = panel.getByText("画像をアップロード", { exact: true });
    await expect(picker).toHaveCSS("background-color", "rgb(37, 99, 235)");
    await expect(picker).toHaveCSS("color", "rgb(255, 255, 255)");
    const [chooser] = await Promise.all([page.waitForEvent("filechooser"), picker.tap()]);
    await chooser.setFiles({
      name: "toolbar.png",
      mimeType: "image/png",
      buffer: Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNQTX4NAAIkAXSaGkHUAAAAAElFTkSuQmCC",
        "base64",
      ),
    });
    const image = page.getByRole("img", { name: "toolbar.png", exact: true });
    await expect(image).toHaveAttribute("src", /^blob:/);
    await expect(image).toHaveJSProperty("naturalWidth", 1);
    await expect(last).toBeVisible();

    await image.tap();
    await toolbar.getByRole("button", { name: "画像を置換", exact: true }).tap();
    const replacement = page.locator(".bn-ak-panel-popover .bn-panel");
    await expect(replacement).toHaveCSS("background-color", editorBackground);
    await expect(replacement.getByText("画像をアップロード", { exact: true })).toBeVisible();
  });
});

for (const theme of ["light", "dark"] as const) {
  test(`エディタ添付操作がブランド Primary と操作状態を継承する: ${theme}`, async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.addInitScript((mode) => localStorage.setItem("veylo-theme", mode), theme);
    await openSample(page);
    await expect(page.locator("html")).toHaveAttribute("data-mode", theme);
    await page.getByText("最後の段落", { exact: true }).click();
    await page.keyboard.press("End");
    await page.keyboard.press("Enter");
    await page.keyboard.type("/");
    await page.getByRole("listbox").getByRole("option", { name: /^画像/ }).click();

    const panel = page.locator(".bn-panel");
    const picker = panel.getByText("画像をアップロード", { exact: true });
    const input = panel.getByLabel("画像をアップロード", { exact: true });
    const primary = "rgb(37, 99, 235)";
    const hover = theme === "dark" ? "rgb(45, 104, 235)" : "rgb(29, 78, 216)";
    const focus = theme === "dark" ? "rgb(147, 197, 253)" : primary;

    await expect(picker).toBeVisible();
    await page.mouse.move(0, 0);
    await expect(picker).toHaveCSS("background-color", primary);
    await expect(picker).toHaveCSS("color", "rgb(255, 255, 255)");

    const selectedTab = panel.getByRole("tab", { selected: true });
    await selectedTab.focus();
    await expect(selectedTab).toBeFocused();
    // The tab panel itself may be a tab stop before the file input.
    for (let step = 0; step < 3; step++) {
      await page.keyboard.press("Tab");
      if (await input.evaluate((element) => document.activeElement === element)) break;
      await expect(panel.locator(":focus")).toHaveCount(1);
    }
    await expect(input).toBeFocused();
    await expect(picker).toHaveCSS("outline-style", "solid");
    await expect(picker).toHaveCSS("outline-color", focus);
    await expect(picker).toHaveCSS("background-color", primary);

    await picker.hover();
    await expect(picker).toHaveCSS("background-color", hover);
    await expect(picker).toHaveCSS("color", "rgb(255, 255, 255)");
    await page.mouse.down();
    try {
      // Keep the button pressed while moving outside the label to isolate :active from :hover.
      await page.mouse.move(0, 0);
      expect(
        await picker.evaluate((element) => element.contains(document.elementFromPoint(0, 0))),
      ).toBe(false);
      await expect(picker).toHaveCSS("background-color", hover);
      await expect(picker).toHaveCSS("color", "rgb(255, 255, 255)");
    } finally {
      await page.mouse.up();
    }
    await expect(picker).toHaveCSS("background-color", primary);
  });
}

test.describe("スマートフォンのキーボード表示", () => {
  test.use({ viewport: { width: 320, height: 844 }, isMobile: true, hasTouch: true });

  test("キーボード表示後もキャレットがツールバーに隠れず、続けて編集できる", async ({ page }) => {
    await openSample(page);
    const last = page.getByText("最後の段落", { exact: true });
    await last.tap();
    await expect(page.getByLabel("ページ本文")).toBeFocused();
    await last.evaluate((paragraph) => {
      const textNode = paragraph.firstChild;
      const selection = window.getSelection();
      if (!textNode || !selection) throw new Error("Missing last paragraph text node");
      const range = document.createRange();
      range.setStart(textNode, textNode.textContent?.length ?? 0);
      range.collapse(true);
      selection.removeAllRanges();
      selection.addRange(range);
      window.scrollBy(0, paragraph.getBoundingClientRect().bottom - 400);
    });
    await page.setViewportSize({ width: 320, height: 420 });
    const toolbar = page.locator(".bn-mobile-formatting-toolbar");
    await expect(toolbar).toBeInViewport();
    await expect(page.locator('[data-testid="topbar"]')).toHaveCSS("position", "static");
    await expect.poll(() => activeLineIsAboveToolbar(last)).toBe(true);
    await page.keyboard.press("Enter");
    await page.keyboard.insertText("続けて編集");
    const typed = page.getByText("続けて編集", { exact: true });
    await expect.poll(() => activeLineIsAboveToolbar(typed)).toBe(true);
    await page.setViewportSize({ width: 320, height: 844 });
    await expect(toolbar).toBeHidden();
  });
});

function activeLineIsAboveToolbar(line: Locator) {
  return line.evaluate((element) => {
    const selection = window.getSelection();
    const toolbar = document.querySelector(".bn-mobile-formatting-toolbar");
    if (!selection?.isCollapsed || !element.contains(selection.focusNode) || !toolbar) return false;
    const bounds = element.getBoundingClientRect();
    return bounds.top >= 0 && bounds.bottom <= toolbar.getBoundingClientRect().top;
  });
}

test("ツールバーと色メニューに不要なスクロールバーを出さず、テーマを継承する", async ({ page }) => {
  await openSample(page);
  for (const dark of [false, true]) {
    if (dark) await page.getByRole("button", { name: "テーマ切り替え", exact: true }).click();
    await selectSampleText(page);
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
      const editor = document.querySelector(".bn-editor");
      if (!editor) throw new Error("Missing editor");
      return {
        color: getComputedStyle(element).color,
        background: getComputedStyle(element).backgroundColor,
        editorBackground: getComputedStyle(editor).backgroundColor,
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
    const expectedBackground = dark ? "rgb(0, 0, 0)" : "rgb(255, 255, 255)";
    expect(surface.editorBackground).toBe(expectedBackground);
    expect(surface.background).toBe(expectedBackground);
    expect(surface.background).not.toBe(surface.color);
    await page.keyboard.press("Escape");
  }
});

test("日本語IME入力・リンク編集・チェックリスト・トグル操作が動作する", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  await openSample(page);

  await page.locator(".bn-trailing-block").click();
  await expect(page.getByLabel("ページ本文")).toBeFocused();
  await page.keyboard.press("Enter");

  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Input.imeSetComposition", {
    text: "にほんご",
    selectionStart: 4,
    selectionEnd: 4,
  });
  await cdp.send("Input.insertText", { text: "日本語入力テスト" });
  const imeLine = page.getByText("日本語入力テスト", { exact: true });
  await expect(imeLine).toBeVisible();

  await imeLine.click({ clickCount: 3 });
  await page.getByRole("button", { name: "リンク", exact: true }).click();
  const popover = page.locator(".bn-form-popover");
  await expect(popover).toBeVisible();
  const urlInput = popover.getByPlaceholder("URLを編集");
  await urlInput.fill("https://example.org/veylo");
  await urlInput.press("Enter");
  await expect(page.getByRole("link", { name: "日本語入力テスト", exact: true })).toHaveAttribute(
    "href",
    "https://example.org/veylo",
  );

  const todo = page.getByRole("checkbox", { name: "完了のタスク", exact: true });
  await todo.click();
  await expect(todo).not.toBeChecked();
  await todo.click();
  await expect(todo).toBeChecked();

  const toggleButton = page.locator(".bn-toggle-button").first();
  await toggleButton.click();
  await expect(page.getByText("詳細の内容", { exact: true })).toBeHidden();
  await toggleButton.click();
  await expect(page.getByText("詳細の内容", { exact: true })).toBeVisible();
});

test("ポインター操作で画像・表のサイズ変更とブロック並び替えができる", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  await openSample(page);

  const image = page.locator(".bn-editor .bn-visual-media").first();
  await image.scrollIntoViewIfNeeded();
  const beforeImage = await image.boundingBox();
  if (!beforeImage) throw new Error("Missing image bounds");
  await image.hover();
  const resizeHandle = page.locator(".bn-editor .bn-resize-handle").last();
  await expect(resizeHandle).toBeVisible();
  const handleBox = await resizeHandle.boundingBox();
  if (!handleBox) throw new Error("Missing resize handle bounds");
  await page.mouse.move(handleBox.x + handleBox.width / 2, handleBox.y + handleBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(handleBox.x - 150, handleBox.y + handleBox.height / 2, { steps: 8 });
  await page.mouse.up();
  await expect
    .poll(async () => (await image.boundingBox())?.width ?? Number.POSITIVE_INFINITY)
    .toBeLessThan(beforeImage.width - 50);

  const firstHeader = page.locator(".bn-editor table th").first();
  await firstHeader.scrollIntoViewIfNeeded();
  const beforeCell = await firstHeader.boundingBox();
  if (!beforeCell) throw new Error("Missing table header bounds");
  await page.mouse.move(beforeCell.x + beforeCell.width - 1, beforeCell.y + beforeCell.height / 2);
  await page.mouse.down();
  await page.mouse.move(
    beforeCell.x + beforeCell.width + 80,
    beforeCell.y + beforeCell.height / 2,
    { steps: 8 },
  );
  await page.mouse.up();
  await expect
    .poll(async () => (await firstHeader.boundingBox())?.width ?? 0)
    .toBeGreaterThan(beforeCell.width + 40);

  const targetBlock = page.getByText("完了のタスク", { exact: true });
  const quote = page.getByText("引用文の読みやすさを確認します。", { exact: true });
  await targetBlock.scrollIntoViewIfNeeded();
  await expect(targetBlock).toBeInViewport();
  await expect(quote).toBeInViewport();
  const quoteBox = await quote.boundingBox();
  if (!quoteBox) throw new Error("Missing quote bounds");
  await page.mouse.move(quoteBox.x + 40, quoteBox.y + quoteBox.height / 2);
  const dragHandle = page.locator('.bn-side-menu [draggable="true"]');
  await expect(dragHandle).toBeVisible();
  const dragBox = await dragHandle.boundingBox();
  if (!dragBox) throw new Error("Missing drag handle bounds");
  // Move horizontally along the same block row so hover stays on quote before dragging.
  await page.mouse.move(dragBox.x + dragBox.width / 2, dragBox.y + dragBox.height / 2);
  await dragHandle.dragTo(targetBlock, { targetPosition: { x: 40, y: 2 }, steps: 10 });
  await expect
    .poll(async () => {
      const moved = await quote.boundingBox();
      const target = await targetBlock.boundingBox();
      return moved && target ? moved.y < target.y : false;
    })
    .toBe(true);
});

test("reduced-motion指定時はネストブロックのインデント線transitionを無効化する", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await openSample(page);

  const indentTransition = await page
    .locator(".bn-block-group .bn-block-group .bn-block-outer")
    .first()
    .evaluate((el) => getComputedStyle(el, "::before").transitionProperty);
  expect(indentTransition).toBe("none");
});

async function readPersistedItemRevisions(page: Page): Promise<Record<string, string>> {
  return page.evaluate(
    async () =>
      new Promise<Record<string, string>>((resolve, reject) => {
        const rawRegistry = localStorage.getItem("veylo-accounts-v1");
        const parsed: unknown = rawRegistry ? JSON.parse(rawRegistry) : null;
        const activeId =
          parsed &&
          typeof parsed === "object" &&
          "activeAccountId" in parsed &&
          typeof parsed.activeAccountId === "string"
            ? parsed.activeAccountId
            : null;
        if (!activeId) {
          reject(new Error("Missing active account ID"));
          return;
        }
        const open = indexedDB.open(`veylo-account-${activeId}`);
        open.addEventListener("error", () =>
          reject(open.error ?? new Error("Failed to open IndexedDB")),
        );
        open.onsuccess = () => {
          const db = open.result;
          let revisions: Record<string, string> = {};
          let settled = false;
          const fail = (cause: unknown) => {
            if (settled) return;
            settled = true;
            db.close();
            reject(cause instanceof Error ? cause : new Error(String(cause)));
          };
          let tx: IDBTransaction;
          try {
            tx = db.transaction(["items"], "readonly");
          } catch (error) {
            fail(error);
            return;
          }
          const req = tx.objectStore("items").getAll();
          req.addEventListener("error", () => fail(req.error));
          req.onsuccess = () => {
            const next: Record<string, string> = {};
            const rows: unknown[] = Array.isArray(req.result) ? req.result : [];
            for (const row of rows) {
              if (
                row &&
                typeof row === "object" &&
                "id" in row &&
                typeof row.id === "string" &&
                "item" in row &&
                row.item &&
                typeof row.item === "object" &&
                "revisionId" in row.item &&
                typeof row.item.revisionId === "string"
              ) {
                next[row.id] = row.item.revisionId;
              }
            }
            revisions = next;
          };
          tx.addEventListener("error", () => fail(tx.error ?? req.error));
          tx.addEventListener("abort", () =>
            fail(tx.error ?? new Error("IndexedDB transaction aborted")),
          );
          tx.addEventListener("complete", () => {
            if (settled) return;
            settled = true;
            db.close();
            resolve(revisions);
          });
        };
      }),
  );
}

test("キーボードショートカットで本文を Undo/Redo でき、ロックと再読込後も維持される", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  const recoveryKey = await openSample(page);

  await page.locator(".bn-trailing-block").click();
  await expect(page.getByLabel("ページ本文")).toBeFocused();
  const syncStatus = page.getByTestId("sync-status-button");
  await expect(syncStatus).toHaveAccessibleName("この端末に保存");
  const probe = page.getByText("undo-probe", { exact: true });
  const beforeRevisions = await readPersistedItemRevisions(page);
  await page.keyboard.type("undo-probe");
  await expect(probe).toBeVisible();
  await expect
    .poll(async () => {
      const current = await readPersistedItemRevisions(page);
      return Object.entries(current).some(([id, rev]) => beforeRevisions[id] !== rev);
    })
    .toBe(true);
  await expect(syncStatus).toHaveAccessibleName("この端末に保存");

  await page.keyboard.press("ControlOrMeta+z");
  await expect(probe).toHaveCount(0);

  await page.keyboard.press("ControlOrMeta+y");
  await expect(probe).toBeVisible();

  await page.keyboard.press("ControlOrMeta+z");
  await expect(probe).toHaveCount(0);

  await page.keyboard.press("ControlOrMeta+Shift+z");
  await expect(probe).toBeVisible();

  await page.keyboard.press("ControlOrMeta+z");
  await expect(probe).toHaveCount(0);

  await page.getByRole("button", { name: "ロック", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "保管庫のロックを解除", exact: true }),
  ).toBeVisible();
  await page.reload();
  await unlockWithRecovery(page, recoveryKey);
  await expect(page.getByText("最後の段落", { exact: true })).toBeVisible();
  await expect(probe).toHaveCount(0);
});

// BlockNote hides the side menu on ancestor scroll. Finish scrolling before moving
// the pointer so a pending scroll event cannot dismiss a newly opened menu.
async function hoverSideMenuTarget(target: Locator) {
  await target.evaluate(async (element) => {
    element.scrollIntoView({ block: "center", behavior: "instant" });
    await new Promise<void>((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
    );
  });
  await target.hover();
}

test("SideMenu + の検索確定後に本文を続けて編集し Undo できる", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  await openSample(page);
  const editor = page.getByLabel("ページ本文");
  const last = editor.getByText("最後の段落", { exact: true });
  await hoverSideMenuTarget(last);
  await page.getByRole("button", { name: "ブロックを追加", exact: true }).click();
  const search = page.getByRole("combobox", { name: "ブロックを検索", exact: true });
  await expect(search).toBeFocused();
  await search.fill("heading");
  await page.keyboard.press("Enter");
  await expect(search).toBeHidden();
  await expect(editor).toBeFocused();
  await page.keyboard.type("edit-probe");
  await expect(editor.getByRole("heading", { name: "edit-probe", exact: true })).toBeVisible();
  await page.keyboard.press("ControlOrMeta+z");
  await expect(editor.getByText("edit-probe", { exact: true })).toHaveCount(0);
  await expect(last).toHaveText("最後の段落");
});

test("Slash Menu は分類・日英別名検索・空結果・IME・キャンセル非破壊と両テーマ境界を満たす", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  await openSample(page);

  const editor = page.getByLabel("ページ本文");
  const countBlocks = () => page.locator(".bn-editor .bn-block-content").count();

  const last = page.getByText("最後の段落", { exact: true });
  await hoverSideMenuTarget(last);
  const initialCount = await countBlocks();
  await page.getByRole("button", { name: "ブロックを追加", exact: true }).click();
  const menu = page.getByRole("listbox", { name: "ブロックを挿入", exact: true });
  await expect(menu).toBeVisible();
  await expect(menu.getByText("基本", { exact: true })).toBeVisible();
  await expect(menu.getByText("メディア", { exact: true })).toBeVisible();
  await expect(menu.getByText("高度なブロック", { exact: true })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(menu).toBeHidden();
  expect(await countBlocks()).toBe(initialCount);

  await page.locator(".bn-trailing-block").click();
  await expect(editor).toBeFocused();
  await page.keyboard.type("/");
  await expect(menu).toBeVisible();
  await expect(menu.locator("kbd").first()).toBeVisible();

  await page.keyboard.type("emoji");
  await expect(menu.getByRole("option", { name: /^絵文字/ })).toBeVisible();
  for (let i = 0; i < 5; i++) await page.keyboard.press("Backspace");

  await page.keyboard.type("てーぶる");
  await expect(menu.getByRole("option", { name: /^表/ })).toBeVisible();
  for (let i = 0; i < 4; i++) await page.keyboard.press("Backspace");

  const headingsBefore = await page.locator('.bn-editor [data-content-type="heading"]').count();
  await page.keyboard.type("a");
  await expect(menu.getByText("基本", { exact: true })).toHaveCount(1);
  await expect(menu.getByText("メディア", { exact: true })).toHaveCount(1);
  await expect(menu.getByText("高度なブロック", { exact: true })).toHaveCount(1);
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("ArrowDown");
  const highlighted = menu.locator('[role="option"][aria-selected="true"]');
  await expect(highlighted).toHaveCount(1);
  await expect(highlighted).toContainText("見出し 1");
  await page.keyboard.press("Enter");
  await expect(menu).toBeHidden();
  await expect(page.locator('.bn-editor [data-content-type="heading"]')).toHaveCount(
    headingsBefore + 1,
  );
  await page.keyboard.press("ControlOrMeta+z");
  await expect(page.locator('.bn-editor [data-content-type="heading"]')).toHaveCount(
    headingsBefore,
  );
  const trailingAfterUndo = page.locator(".bn-trailing-block");
  if ((await trailingAfterUndo.count()) > 0) {
    await trailingAfterUndo.click();
  } else {
    await editor.locator('[data-content-type="paragraph"]').last().click();
  }
  await page.keyboard.type("/");

  await page.keyboard.type("zzz");
  await expect(page.getByRole("status", { name: "検索結果", exact: true })).toHaveText(
    "一致するブロックがありません",
  );
  await expect(editor).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(menu).toBeHidden();

  // Literal "/" text must be preserved when opening SideMenu "+" and inserting divider after it.
  await page.locator(".bn-trailing-block").click();
  await page.keyboard.insertText("/");
  const literalSlash = editor.locator("p", { hasText: /^\/$/ }).last();
  await expect(literalSlash).toBeVisible();
  const dividersBefore = await page.locator('.bn-editor [data-content-type="divider"]').count();
  await literalSlash.hover();
  await page.getByRole("button", { name: "ブロックを追加", exact: true }).click();
  await expect(menu).toBeVisible();
  const insertSearch = page.getByRole("combobox", { name: "ブロックを検索", exact: true });
  await expect(insertSearch).toBeVisible();
  await expect(insertSearch).toBeFocused();
  await page.keyboard.type("divider");
  await expect(menu.getByRole("option", { name: /^区切り線/ })).toBeVisible();
  await page.keyboard.press("Enter");
  await expect(editor).toBeFocused();
  await expect(literalSlash).toHaveText("/");
  await expect(page.locator('.bn-editor [data-content-type="divider"]')).toHaveCount(
    dividersBefore + 1,
  );
  await page.keyboard.press("ControlOrMeta+z");
  await page.keyboard.press("Backspace");

  // Clicking another paragraph while SideMenu "+" menu is open dismisses menu without restoring prior selection.
  await last.click();
  await page.keyboard.press("End");
  await last.hover();
  await page.getByRole("button", { name: "ブロックを追加", exact: true }).click();
  await expect(menu).toBeVisible();
  const introParagraph = page.getByText("通常の本文。", { exact: false }).first();
  await introParagraph.click();
  await expect(menu).toBeHidden();
  await page.keyboard.insertText("[click]");
  await expect(introParagraph).toContainText("[click]");
  await page.keyboard.press("ControlOrMeta+z");

  // Consecutive code blocks allow SideMenu "+" to open and insert after target code block.
  await editor.locator('[data-content-type="paragraph"]').last().click();
  await page.keyboard.type("/code");
  await menu.getByRole("option", { name: /^コードブロック/ }).click();
  await page.keyboard.insertText("const first = 1;");
  await page.locator(".bn-trailing-block").click();
  await page.keyboard.type("/code");
  await menu.getByRole("option", { name: /^コードブロック/ }).click();
  await expect(menu).toHaveCount(0);
  await page.keyboard.insertText("const second = 2;");
  const secondCodeBlock = editor.locator('[data-content-type="codeBlock"]').last();
  await page.locator(".bn-trailing-block").scrollIntoViewIfNeeded();
  await secondCodeBlock.scrollIntoViewIfNeeded();
  await secondCodeBlock.hover();
  await page.getByRole("button", { name: "ブロックを追加", exact: true }).click();
  await expect(menu).toBeVisible();
  const dividersAfterCodeBefore = await page
    .locator('.bn-editor [data-content-type="divider"]')
    .count();
  await expect(menu.getByRole("option", { name: /^区切り線/ })).toBeVisible();
  await menu.getByRole("option", { name: /^区切り線/ }).click();
  await expect(menu).toHaveCount(0);
  await expect(page.locator('.bn-editor [data-content-type="divider"]')).toHaveCount(
    dividersAfterCodeBefore + 1,
  );
  expect(
    await secondCodeBlock.evaluate(
      (el) =>
        el
          .closest(".bn-block-outer")
          ?.nextElementSibling?.querySelector('[data-content-type="divider"]') !== null,
    ),
  ).toBe(true);
  for (let i = 0; i < 5; i++) await page.keyboard.press("ControlOrMeta+z");

  // Consecutive codeBlock -> SideMenu "+" -> EmojiPicker cancel leaves adjacent paragraph unchanged, and picking an emoji inserts right after target codeBlock.
  await editor.locator('[data-content-type="paragraph"]').last().click();
  await page.keyboard.type("/code");
  await menu.getByRole("option", { name: /^コードブロック/ }).click();
  await page.keyboard.insertText("const emojiCode = 1;");
  await page.locator(".bn-trailing-block").click();
  await page.keyboard.insertText("keep-tail");
  const tailPara = editor.getByText("keep-tail", { exact: true });
  const emojiCodeBlock = editor.locator('[data-content-type="codeBlock"]').last();
  await emojiCodeBlock.scrollIntoViewIfNeeded();
  await emojiCodeBlock.hover();
  await page.getByRole("button", { name: "ブロックを追加", exact: true }).click();
  await expect(menu).toBeVisible();
  await menu.getByRole("option", { name: /^絵文字/ }).click();
  const emojiSearch = page.getByRole("combobox", { name: "絵文字を検索", exact: true });
  await expect(emojiSearch).toBeVisible();
  await expect(emojiSearch).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(emojiSearch).toBeHidden();
  await expect(tailPara).toHaveText("keep-tail");

  await emojiCodeBlock.hover();
  await page.getByRole("button", { name: "ブロックを追加", exact: true }).click();
  await expect(menu).toBeVisible();
  await menu.getByRole("option", { name: /^絵文字/ }).click();
  const firstEmoji = page.locator('.bn-insert-emoji-grid [role="option"]').first();
  await expect(firstEmoji).toBeVisible();
  const emojiChar = await firstEmoji.textContent();
  await firstEmoji.click();
  await expect(emojiSearch).toBeHidden();
  expect(
    await emojiCodeBlock.evaluate((el, expected) => {
      const sibling = el.closest(".bn-block-outer")?.nextElementSibling;
      return sibling ? sibling.textContent.trim() === expected?.trim() : false;
    }, emojiChar),
  ).toBe(true);
  await expect(tailPara).toHaveText("keep-tail");
  for (let i = 0; i < 4; i++) await page.keyboard.press("ControlOrMeta+z");

  // Opening Ctrl+F or Ctrl+K while "+" menu is open dismisses menu without focus conflict.
  await last.hover();
  await page.getByRole("button", { name: "ブロックを追加", exact: true }).click();
  await expect(menu).toBeVisible();
  await page.keyboard.press("ControlOrMeta+f");
  const docSearchInput = page.getByRole("searchbox", { name: "ページ内を検索" });
  await expect(docSearchInput).toBeVisible();
  await expect(docSearchInput).toBeFocused();
  await expect(menu).toBeHidden();
  await page.keyboard.press("Escape");
  await expect(docSearchInput).toBeHidden();

  await last.scrollIntoViewIfNeeded();
  await last.hover();
  await page.getByRole("button", { name: "ブロックを追加", exact: true }).click();
  await expect(menu).toBeVisible();
  await page.keyboard.press("ControlOrMeta+k");
  const quickOpenSearch = page.getByRole("combobox", { name: "移動先のページを検索" });
  await expect(quickOpenSearch).toBeVisible();
  await expect(quickOpenSearch).toBeFocused();
  await expect(menu).toBeHidden();
  await page.keyboard.press("Escape");

  await editor.locator('[data-content-type="paragraph"]').last().click();

  await page.keyboard.press("Enter");
  await page.keyboard.type("/");
  await expect(menu).toBeVisible();
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Input.imeSetComposition", {
    text: "みだし",
    selectionStart: 3,
    selectionEnd: 3,
  });
  await page.keyboard.press("ArrowDown");
  await expect(menu).toBeVisible();
  await cdp.send("Input.insertText", { text: "見出し" });
  await expect(menu.getByRole("option", { name: /^見出し 1/ })).toBeVisible();
  await page.keyboard.press("Escape");

  for (const dark of [false, true]) {
    if (dark) await page.getByRole("button", { name: "テーマ切り替え", exact: true }).click();
    await page.locator(".bn-trailing-block").click();
    await page.keyboard.type("/");
    await expect(menu).toBeVisible();
    const expectedBg = dark ? "rgb(0, 0, 0)" : "rgb(255, 255, 255)";
    await expect(menu.locator("..")).toHaveCSS("background-color", expectedBg);
    await expect(menu.locator("..")).toHaveCSS("box-shadow", /rgb/);
    await page.keyboard.press("Escape");

    await selectSampleText(page);
    const boldBtn = page.getByRole("button", { name: "太字", exact: true });
    await boldBtn.hover();
    const tooltip = page.getByRole("tooltip");
    await expect(tooltip).toBeVisible();
    await expect(tooltip).toHaveCSS("background-color", expectedBg);
    await expect(editor).toHaveCSS("outline-style", "none");
  }
});

test.describe("モバイル + ボタンの非破壊動作", () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

  test("モバイルツールバーの + で開いてキャンセルしても文書とブロック数を変更しない", async ({
    page,
  }) => {
    await openSample(page);
    const last = page.getByText("最後の段落", { exact: true });
    await last.tap();
    await page.keyboard.press("End");
    await page.setViewportSize({ width: 390, height: 500 });
    const beforeCount = await page.locator(".bn-editor .bn-block-content").count();
    const toolbar = page.locator(".bn-mobile-formatting-toolbar");
    await toolbar.getByRole("button", { name: "ブロックを追加", exact: true }).tap();
    const menu = page.getByRole("listbox", { name: "ブロックを挿入", exact: true });
    await expect(menu).toBeVisible();
    const insertSearch = page.getByRole("combobox", { name: "ブロックを検索", exact: true });
    await expect(insertSearch).toBeVisible();
    await expect(insertSearch).toBeFocused();
    await page.keyboard.type("heading");
    await expect(last).toHaveText("最後の段落");
    await expect(menu.getByRole("option", { name: /^見出し 1/ })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(menu).toBeHidden();
    expect(await page.locator(".bn-editor .bn-block-content").count()).toBe(beforeCount);
    await expect(last).toHaveText("最後の段落");
  });
});

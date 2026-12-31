import { flushSync } from "react-dom";
import { expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import {
  createFromStandardTemplate,
  initialize,
  lockVault,
  openVault,
  remove,
  useVault,
} from "@/application/vault.client";
import { initial, mount, registerFixtureHooks, workspace } from "@/ui/ui.fixture";
import { requireValue } from "@veylo/shared";

registerFixtureHooks();

const starterRegion = () => page.getByRole("region", { name: "標準テンプレート", exact: true });

it("inserts standard template blocks on a newly added blank page, persists across vault lock/reopen, and supports undo", async () => {
  await workspace();
  await userEvent.click(page.getByRole("button", { name: "ページを追加", exact: true }));

  const title = page.getByLabelText("ページタイトル");
  await expect.element(title).toHaveValue("無題のページ");
  const starter = page.getByRole("region", { name: "標準テンプレート", exact: true });
  await expect.element(starter).toBeVisible();

  await userEvent.click(starter.getByRole("button", { name: "議事録テンプレート", exact: true }));

  await expect.element(starter).not.toBeInTheDocument();
  await expect.element(title).toHaveValue("議事録");
  await expect
    .element(page.getByRole("button", { name: "ページアイコンを変更", exact: true }))
    .toHaveTextContent("📝");

  const editor = page.getByRole("textbox", { name: "ページ本文", exact: true });
  await expect.element(editor.getByRole("heading", { name: "概要", exact: true })).toBeVisible();
  await expect.element(editor.getByText("日時：", { exact: true })).toBeVisible();
  await expect
    .element(editor.getByRole("heading", { name: "ネクストアクション", exact: true }))
    .toBeVisible();
  await expect
    .poll(() => editor.element().querySelectorAll('input[type="checkbox"]').length)
    .toBe(1);
  await expect.poll(() => useVault.getState().unsaved).toBe(0);

  const createdId = requireValue(useVault.getState().selected);

  // Undo reverts the body back to a blank paragraph and re-exposes the template starter
  await userEvent.keyboard("{Control>}z{/Control}");
  await expect
    .element(page.getByRole("region", { name: "標準テンプレート", exact: true }))
    .toBeVisible();

  // Redo restores the inserted template blocks and persists across lock + unlock
  await userEvent.keyboard("{Control>}{Shift>}z{/Shift}{/Control}");
  await expect
    .element(page.getByRole("region", { name: "標準テンプレート", exact: true }))
    .not.toBeInTheDocument();
  window.dispatchEvent(new Event("veylo:flush"));
  await expect.poll(() => useVault.getState().unsaved).toBe(0);

  await lockVault();
  await openVault(initial.recoveryKey);
  useVault.setState({ selected: createdId });
  mount();
  await initialize();

  await expect.element(page.getByLabelText("ページタイトル")).toHaveValue("議事録");
  const reopenedEditor = page.getByRole("textbox", { name: "ページ本文", exact: true });
  await expect
    .element(reopenedEditor.getByRole("heading", { name: "概要", exact: true }))
    .toBeVisible();
  await expect
    .element(reopenedEditor.getByRole("heading", { name: "ネクストアクション", exact: true }))
    .toBeVisible();
  await expect
    .element(page.getByRole("region", { name: "標準テンプレート", exact: true }))
    .not.toBeInTheDocument();
});

it("preserves user-customized title and icon when applying a standard template to an empty body", async () => {
  await workspace();
  await userEvent.click(page.getByRole("button", { name: "ページを追加", exact: true }));

  const title = page.getByLabelText("ページタイトル");
  await userEvent.clear(title);
  await userEvent.type(title, "2026-12-31 設計レビュー");
  await userEvent.tab();
  const icon = page.getByRole("button", { name: "ページアイコンを変更", exact: true });
  await icon.click();
  await page.getByRole("combobox", { name: "絵文字を検索" }).fill("herb");
  await page.getByRole("option", { name: "ハーブ", exact: true }).click();
  await expect
    .element(page.getByRole("button", { name: "ページアイコンを変更", exact: true }))
    .toHaveTextContent("🌿");

  const starter = page.getByRole("region", { name: "標準テンプレート", exact: true });
  await expect.element(starter).toBeVisible();
  await userEvent.click(starter.getByRole("button", { name: "仕様書テンプレート", exact: true }));

  await expect.element(starter).not.toBeInTheDocument();
  await expect.element(title).toHaveValue("2026-12-31 設計レビュー");
  await expect
    .element(page.getByRole("button", { name: "ページアイコンを変更", exact: true }))
    .toHaveTextContent("🌿");

  await icon.click();
  await page.getByRole("button", { name: "既定のアイコンに戻す" }).click();
  await expect.element(icon).toHaveTextContent("📄");

  const editor = page.getByRole("textbox", { name: "ページ本文", exact: true });
  await expect
    .element(editor.getByRole("heading", { name: "背景・目的", exact: true }))
    .toBeVisible();
  await expect
    .element(editor.getByRole("heading", { name: "確認項目・未決事項", exact: true }))
    .toBeVisible();
  await expect.poll(() => useVault.getState().unsaved).toBe(0);
});

it("hides template starter during IME composition, typing, page lock, viewer mode, and user-template editing", async () => {
  await workspace();
  await userEvent.click(page.getByRole("button", { name: "ページを追加", exact: true }));

  await expect.element(starterRegion()).toBeVisible();

  const editor = page.getByRole("textbox", { name: "ページ本文", exact: true });
  const editorEl = editor.element();
  editorEl.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true, data: "あ" }));
  await expect.element(starterRegion()).not.toBeInTheDocument();

  editorEl.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "" }));
  await expect.element(starterRegion()).toBeVisible();

  // Locking the page hides the starter immediately
  await userEvent.click(page.getByRole("button", { name: "ページをロック", exact: true }));
  await expect.element(starterRegion()).not.toBeInTheDocument();
  await userEvent.click(page.getByRole("button", { name: "ページのロックを解除", exact: true }));
  await expect.element(starterRegion()).toBeVisible();

  // Saving as a user-defined template selects the template page, which hides the starter
  await userEvent.click(page.getByRole("button", { name: "テンプレートとして保存", exact: true }));
  await expect
    .poll(() =>
      Boolean(
        useVault.getState().items.find((i) => i.id === useVault.getState().selected)?.template,
      ),
    )
    .toBe(true);
  await expect.element(starterRegion()).not.toBeInTheDocument();

  // Viewer workspace hides the starter on empty pages too
  await userEvent.click(page.getByRole("button", { name: "ページを追加", exact: true }));
  await expect.element(starterRegion()).toBeVisible();
  const icon = page.getByRole("button", { name: "ページアイコンを変更", exact: true });
  await icon.click();
  const picker = page.getByRole("dialog", { name: "ページアイコンを選択" });
  await expect.element(picker).toBeVisible();
  const wsId = requireValue(useVault.getState().workspaceId);
  flushSync(() => {
    useVault.setState({
      workspaces: [
        {
          id: wsId,
          ownerId: crypto.randomUUID(),
          name: "Shared Viewer",
          metadata: null,
          access: {
            vaultId: wsId,
            keyVersion: 1,
            wrappedKey: { v: 1 as const, iv: "iv", data: "data" },
          },
          role: "viewer",
        },
      ],
    });
  });
  await expect.element(starterRegion()).not.toBeInTheDocument();
  await expect.element(icon).toBeDisabled();
  await expect.element(picker).not.toBeInTheDocument();
});

it("creates a page directly from a standard template in the zero-page empty workspace state", async () => {
  const { a, b } = await workspace();
  await remove(b);
  await remove(a);

  await expect
    .element(page.getByRole("heading", { name: "ページがありません", exact: true }))
    .toBeVisible();
  const starter = page.getByRole("region", { name: "標準テンプレート", exact: true });
  await expect.element(starter).toBeVisible();

  await userEvent.click(
    starter.getByRole("button", { name: "チェックリストテンプレート", exact: true }),
  );

  await expect.element(page.getByLabelText("ページタイトル")).toHaveValue("チェックリスト");
  await expect
    .element(page.getByRole("button", { name: "ページアイコンを変更", exact: true }))
    .toHaveTextContent("✅");
  const editor = page.getByRole("textbox", { name: "ページ本文", exact: true });
  await expect
    .element(editor.getByRole("heading", { name: "やること", exact: true }))
    .toBeVisible();
  await expect
    .poll(() => editor.element().querySelectorAll('input[type="checkbox"]').length)
    .toBe(3);
  await expect.poll(() => useVault.getState().unsaved).toBe(0);

  const parentId = requireValue(useVault.getState().selected);
  await createFromStandardTemplate("daily-note", parentId);
  const child = requireValue(
    useVault.getState().items.find((item) => item.id === useVault.getState().selected),
  );
  expect(child.parentId).toBe(parentId);
  expect(child.title).toBe("日報");
  expect(child.icon).toBe("📅");
});

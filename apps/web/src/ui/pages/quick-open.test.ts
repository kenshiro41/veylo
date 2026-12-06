import { flushSync } from "react-dom";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { lockVault, save, useVault } from "@/application/vault.client";
import { initial, registerFixtureHooks, workspace } from "@/ui/ui.fixture";
import { createItem } from "@veylo/core";

registerFixtureHooks();

it("opens via Ctrl+K, Cmd+K, and topbar button, searches via PageSearchIndex, navigates with keyboard, and cancels cleanly", async () => {
  const { a, b } = await workspace();
  const c = {
    ...createItem(b.id),
    id: "00000000-0000-4000-8000-000000000003",
    title: "Gamma",
    tags: ["roadmap"],
    blocks: [{ type: "paragraph", content: "Unique quick open body" }],
  };
  await save(c);

  const titleInput = page.getByLabelText("ページタイトル");
  await titleInput.click();
  await expect.element(titleInput).toHaveFocus();

  // Ctrl+K from title input opens Quick Open; Escape restores focus to title input
  await userEvent.keyboard("{Control>}k{/Control}");
  const dialog = page.getByRole("dialog", { name: "ページへ移動" });
  const searchInput = page.getByRole("combobox", { name: "移動先のページを検索" });
  await expect.element(dialog).toBeVisible();
  await expect.element(searchInput).toHaveFocus();
  await expect.element(dialog.getByText("Alpha / Beta")).toBeVisible();

  await userEvent.keyboard("{Escape}");
  await expect.element(dialog).not.toBeInTheDocument();
  await expect.element(titleInput).toHaveFocus();
  expect(useVault.getState().selected).toBe(a.id);

  // Meta+K opens Quick Open; second Meta+K toggles it closed and restores focus
  await userEvent.keyboard("{Meta>}k{/Meta}");
  await expect.element(dialog).toBeVisible();
  await expect.element(searchInput).toHaveFocus();
  await userEvent.keyboard("{Meta>}k{/Meta}");
  await expect.element(dialog).not.toBeInTheDocument();
  await expect.element(titleInput).toHaveFocus();

  // Topbar button opens Quick Open; Escape returns focus to topbar button
  const trigger = page.getByRole("button", { name: "ページへ移動", exact: true });
  await trigger.click();
  await expect.element(dialog).toBeVisible();
  await expect.element(searchInput).toHaveFocus();
  await userEvent.keyboard("{Escape}");
  await expect.element(dialog).not.toBeInTheDocument();
  await expect.element(trigger).toHaveFocus();

  // Search by body text, clear, then search by title and select with Enter (moves focus to opened page title)
  await trigger.click();
  await searchInput.fill("UNIQUE QUICK OPEN BODY");
  const list = page.getByRole("listbox", { name: "移動先のページ" });
  await expect.element(list.getByRole("option")).toHaveLength(1);
  await expect.element(list.getByRole("option")).toMatchTextContent(/Gamma/);
  await expect.element(list.getByRole("option")).toMatchTextContent(/Alpha \/ Beta/);

  await dialog.getByRole("button", { name: "検索をクリア", exact: true }).click();
  await expect.element(searchInput).toHaveValue("");
  await expect.element(searchInput).toHaveFocus();

  // Edit current page title before switching via Quick Open to verify veylo:flush runs
  await userEvent.keyboard("{Escape}");
  await titleInput.fill("Alpha Edited");
  await userEvent.keyboard("{Control>}k{/Control}");
  await searchInput.fill("Gamma");
  await userEvent.keyboard("{Enter}");
  await expect.element(dialog).not.toBeInTheDocument();
  expect(useVault.getState().selected).toBe(c.id);
  await expect.element(page.getByLabelText("ページタイトル")).toHaveValue("Gamma");
  await expect.element(page.getByLabelText("ページタイトル")).toHaveFocus();
  expect(useVault.getState().items.find((item) => item.id === a.id)?.title).toBe("Alpha Edited");

  // Recent page order prioritizes previously visited page (Alpha Edited) right after opening
  await userEvent.keyboard("{Control>}k{/Control}");
  const options = list.getByRole("option");
  await expect.element(options.first()).toMatchTextContent(/Alpha Edited/);
  await userEvent.keyboard("{ArrowDown}{Enter}");
  await expect.element(dialog).not.toBeInTheDocument();
});

it("opens Quick Open from an un-selected BlockNote cursor but preserves Ctrl+K link creation when text is selected", async () => {
  await workspace();
  const editor = page.getByLabelText("ページ本文");
  await expect.element(editor).toBeVisible();
  await editor.click();
  await userEvent.keyboard("LinkTarget");

  // Collapsed cursor inside editor: Ctrl+K opens Quick Open
  await userEvent.keyboard("{Control>}k{/Control}");
  const dialog = page.getByRole("dialog", { name: "ページへ移動" });
  await expect.element(dialog).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(dialog).not.toBeInTheDocument();

  // Selected text inside editor: BlockNote handles Ctrl+K to open link creation popover
  await editor.click();
  await userEvent.keyboard("{Shift>}{ArrowLeft}{ArrowLeft}{ArrowLeft}{ArrowLeft}{/Shift}");
  await expect.poll(() => document.querySelector('[data-test="createLink"]')).not.toBeNull();
  await userEvent.keyboard("{Control>}k{/Control}");
  await expect.element(dialog).not.toBeInTheDocument();
  await expect
    .poll(() => document.querySelector('input[placeholder*="URL"], input[name="url"]'))
    .not.toBeNull();
});

it("defers Enter, Escape, and empty announcement during IME composition", async () => {
  const { a } = await workspace();
  await userEvent.keyboard("{Control>}k{/Control}");
  const dialog = page.getByRole("dialog", { name: "ページへ移動" });
  const search = page.getByRole("combobox", { name: "移動先のページを検索" });
  const status = dialog.getByRole("status", { name: "検索結果" });

  search.element().dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
  await search.fill("該当なし");
  await expect.element(status).toHaveTextContent("");

  // Escape and Enter during composition must not close or navigate
  await userEvent.keyboard("{Escape}");
  await expect.element(dialog).toBeVisible();
  await userEvent.keyboard("{Enter}");
  await expect.element(dialog).toBeVisible();
  expect(useVault.getState().selected).toBe(a.id);

  search
    .element()
    .dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "該当なし" }));
  await expect.element(status).toHaveTextContent("該当するページが見つかりません");

  await search.fill("Beta");
  await expect.element(status).toHaveTextContent("");
  await userEvent.keyboard("{Enter}");
  await expect.element(dialog).not.toBeInTheDocument();
  await expect.element(page.getByLabelText("ページタイトル")).toHaveValue("Beta");
});

it("clears dialog and search state on lock, account change, and workspace switch without cross-scope leaks", async () => {
  const { a, b } = await workspace();
  const ws1Id = useVault.getState().workspaceId ?? initial.bundle.vaults[0].id;
  const ws2Id = crypto.randomUUID();
  const ws1Pages = [a, b];
  const ws2Page = {
    ...createItem(),
    id: "00000000-0000-4000-8000-000000000099",
    title: "Workspace Two Secret",
  };
  useVault.setState({
    workspaces: [
      { id: ws1Id, ownerId: initial.bundle.id, name: "Personal", metadata: null },
      { id: ws2Id, ownerId: initial.bundle.id, name: "Team", metadata: null },
    ],
    workspaceId: ws1Id,
  });

  // Visit Beta so Alpha is in recent history, then open Quick Open
  useVault.setState({ selected: b.id });
  await userEvent.keyboard("{Control>}k{/Control}");
  const dialog = page.getByRole("dialog", { name: "ページへ移動" });
  const search = page.getByRole("combobox", { name: "移動先のページを検索" });
  await expect.element(dialog).toBeVisible();
  await search.fill("Alpha");

  // Workspace switch closes Quick Open and clears previous query/history
  flushSync(() => {
    useVault.setState({
      workspaceId: ws2Id,
      items: [ws2Page],
      selected: ws2Page.id,
    });
  });
  await expect.element(dialog).not.toBeInTheDocument();
  await userEvent.keyboard("{Control>}k{/Control}");
  await expect.element(dialog).toBeVisible();
  await expect.element(search).toHaveValue("");
  await expect.element(dialog).toMatchTextContent(/Workspace Two Secret/);
  await expect.element(dialog).not.toMatchTextContent(/Alpha/);
  await expect.element(dialog).not.toMatchTextContent(/Beta/);

  // Account switch closes Quick Open and resets scope
  flushSync(() => {
    useVault.setState({
      accountId: crypto.randomUUID(),
      items: ws1Pages,
      selected: a.id,
    });
  });
  await expect.element(dialog).not.toBeInTheDocument();

  // Lock clears Quick Open, DOM plaintext, and disables Ctrl+K while locked
  await userEvent.keyboard("{Control>}k{/Control}");
  await expect.element(dialog).toBeVisible();
  await lockVault();
  await expect.element(dialog).not.toBeInTheDocument();
  expect(document.body.textContent).not.toContain("Alpha");
  expect(document.body.textContent).not.toContain("Workspace Two Secret");

  await userEvent.keyboard("{Control>}k{/Control}");
  await expect.element(page.getByRole("dialog", { name: "ページへ移動" })).not.toBeInTheDocument();
});

it("handles viewer workspaces, deleted pages, uncached page bodies, and overlay mutual exclusion", async () => {
  const previousWidth = window.innerWidth;
  const previousHeight = window.innerHeight;
  try {
    const { a, b } = await workspace();
    const uncached = {
      ...createItem(),
      id: "00000000-0000-4000-8000-000000000050",
      title: "Uncached Title",
      tags: ["remote-tag"],
      blocks: [],
    };
    const wsId = useVault.getState().workspaceId ?? initial.bundle.vaults[0].id;
    const fetchSpy = vi.mocked(fetch);
    fetchSpy.mockClear();

    flushSync(() => {
      useVault.setState({
        items: [a, b, uncached],
        uncachedPages: new Set([uncached.id]),
        workspaces: [
          {
            id: wsId,
            ownerId: crypto.randomUUID(),
            name: "Viewer WS",
            metadata: null,
            role: "viewer",
          },
        ],
        workspaceId: wsId,
      });
    });

    // Does not open when another modal dialog (settings) is already open
    await page.getByRole("button", { name: "設定とセキュリティ", exact: true }).click();
    const settings = page.getByRole("dialog", { name: "設定とセキュリティ" });
    await expect.element(settings).toBeVisible();
    await userEvent.keyboard("{Control>}k{/Control}");
    await expect
      .element(page.getByRole("dialog", { name: "ページへ移動" }))
      .not.toBeInTheDocument();
    await userEvent.keyboard("{Escape}");
    await expect.element(settings).not.toBeInTheDocument();

    // Viewer can search uncached pages by title/tag with explicit scope note and zero body fetches
    await userEvent.keyboard("{Control>}k{/Control}");
    const dialog = page.getByRole("dialog", { name: "ページへ移動" });
    await expect.element(dialog).toBeVisible();
    await expect
      .element(dialog.getByText("未取得のページ本文（1件）はタイトルとタグのみ検索対象です"))
      .toBeVisible();
    const search = page.getByRole("combobox", { name: "移動先のページを検索" });
    await search.fill("remote-tag");
    const list = page.getByRole("listbox", { name: "移動先のページ" });
    await expect.element(list.getByRole("option")).toHaveLength(1);
    await expect.element(list.getByRole("option")).toMatchTextContent(/Uncached Title/);
    await expect.element(list.getByRole("option")).toMatchTextContent(/本文未取得/);
    expect(fetchSpy).not.toHaveBeenCalled();

    // Deleted page disappears immediately and cannot be selected
    await search.fill("");
    await expect.element(list.getByRole("option")).toHaveLength(3);
    flushSync(() => {
      useVault.setState({ items: [a, b], uncachedPages: new Set() });
    });
    await expect.element(list.getByRole("option")).toHaveLength(2);
    await expect.element(dialog).not.toMatchTextContent(/Uncached Title/);

    // Viewer can navigate to Beta via Enter
    await search.fill("Beta");
    await userEvent.keyboard("{Enter}");
    await expect.element(dialog).not.toBeInTheDocument();
    expect(useVault.getState().selected).toBe(b.id);

    // Mobile drawer + Quick Open mutual exclusion and focus return to menu button
    await page.viewport(390, 844);
    const menu = page.getByRole("button", { name: "メニュー", exact: true });
    await menu.click();
    const sidebarDrawer = page.getByRole("dialog", { name: "サイドバー" });
    await expect.element(sidebarDrawer).toBeVisible();

    await userEvent.keyboard("{Control>}k{/Control}");
    await expect.element(page.getByTestId("sidebar")).not.toBeVisible();
    await expect.element(sidebarDrawer).not.toBeInTheDocument();
    await expect.element(dialog).toBeVisible();
    await expect.element(search).toHaveFocus();

    await userEvent.keyboard("{Escape}");
    await expect.element(dialog).not.toBeInTheDocument();
    await expect.element(menu).toHaveFocus();
  } finally {
    await page.viewport(previousWidth, previousHeight);
  }
});

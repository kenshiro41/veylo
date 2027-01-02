import { flushSync } from "react-dom";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { lockVault, save, useVault } from "@/application/vault.client";
import { initial, registerFixtureHooks, workspace } from "@/ui/ui.fixture";
import { createItem } from "@veylo/core";

registerFixtureHooks();

it("creates a daily note offline and reopens it from the palette and shortcut", async () => {
  await workspace();
  vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
  const before = useVault.getState().items.length;
  const alpha = page.getByTestId("page-link").filter({ hasText: "Alpha" });
  const body = page.getByLabelText("ページ本文");
  await page.getByRole("button", { name: "今日のノート" }).click();
  await expect.poll(() => useVault.getState().items.length).toBe(before + 1);
  await expect.element(body).toHaveFocus();
  const daily = useVault.getState().selected;
  await alpha.click();
  await userEvent.keyboard("{Control>}k{/Control}");
  await page.getByRole("combobox", { name: "移動先のページを検索" }).fill("> daily");
  await page.getByRole("option", { name: "今日のノートを開く" }).click();
  await expect.poll(() => useVault.getState().selected).toBe(daily);
  await expect.element(body).toHaveFocus();
  await alpha.click();
  await userEvent.keyboard("{Control>}{Shift>}y{/Shift}{/Control}");
  await expect.poll(() => useVault.getState().selected).toBe(daily);
  await expect.element(body).toHaveFocus();
  expect(useVault.getState().items).toHaveLength(before + 1);
});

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

it("toggles favorites by keyboard and combines body search with local page filters", async () => {
  await workspace();
  const from = new Date().toLocaleDateString("sv-SE");
  await save({
    ...createItem(),
    title: "Gamma",
    favorite: true,
    tags: ["work"],
    blocks: [
      { type: "paragraph", content: "Quarterly budget" },
      { type: "file", props: { url: `veylo-file:${crypto.randomUUID()}`, name: "budget.pdf" } },
    ],
  });

  await userEvent.keyboard("{Control>}k{/Control}");
  const dialog = page.getByRole("dialog", { name: "ページへ移動" });
  const search = dialog.getByRole("combobox", { name: "移動先のページを検索" });
  const options = dialog.getByRole("listbox").getByRole("option");
  await expect.element(search).toHaveFocus();
  await userEvent.keyboard("{Tab}{Enter}{Tab}");
  const favorite = dialog.getByRole("button", { name: "お気に入り", exact: true });
  await expect.element(favorite).toHaveFocus();
  await userEvent.keyboard(" ");
  await expect.element(options).toHaveLength(2);
  await expect.element(dialog.getByRole("option", { name: /Beta/ })).not.toBeInTheDocument();
  await userEvent.keyboard(" ");
  await expect.element(options).toHaveLength(3);

  await dialog.getByLabelText("タグを追加").selectOptions("work");
  await dialog.getByRole("button", { name: "添付あり" }).click();
  await dialog.getByLabelText("更新日（開始）").fill(from);
  await expect.element(search).toHaveValue(`tag:work has:attachment from:${from}`);
  await expect.element(options).toHaveLength(1);
  await expect.element(options).toMatchTextContent(/Gamma/);
  await dialog.getByRole("button", { name: "#work を解除" }).click();
  await expect.element(search).toHaveValue(`has:attachment from:${from}`);

  const to = new Date().toLocaleDateString("sv-SE");
  const filters = `tag:work has:attachment is:favorite from:${from} to:${to}`;
  await search.fill(`quarterly ${filters}`);
  await expect.element(options).toHaveLength(1);
  await expect.element(options).toMatchTextContent(/Gamma/);
  await search.fill(`quarterly ${filters.replace("tag:work", "tag:personal")}`);
  await expect.element(options).toHaveLength(0);
});

it("filters Quick Open by block types and parameterized image/code filters, including filter chips", async () => {
  await workspace();
  await save({
    ...createItem(),
    title: "Literal Note",
    blocks: [{ type: "paragraph", content: "画像 image の本文" }],
  });
  await save({
    ...createItem(),
    title: "Visual Note",
    blocks: [
      { type: "paragraph", content: "構成図の解説" },
      {
        type: "image",
        props: {
          url: `veylo-file:${crypto.randomUUID()}`,
          alt: "構成図",
          caption: "設計メモ",
        },
      },
    ],
  });
  await save({
    ...createItem(),
    title: "Code Note",
    blocks: [{ type: "codeBlock", props: { language: "ts", content: "const x = 1;" } }],
  });

  await userEvent.keyboard("{Control>}k{/Control}");
  const dialog = page.getByRole("dialog", { name: "ページへ移動" });
  const search = dialog.getByRole("combobox", { name: "移動先のページを検索" });
  const list = dialog.getByRole("listbox", { name: "移動先のページ" });
  const options = list.getByRole("option");

  await search.fill("画像");
  await expect.element(options).toHaveLength(1);
  await expect.element(options).toMatchTextContent(/Literal Note/);

  await search.fill("image");
  await expect.element(options).toHaveLength(1);
  await expect.element(options).toMatchTextContent(/Literal Note/);

  await search.fill("has:image");
  await expect.element(options).toHaveLength(1);
  await expect.element(options).toMatchTextContent(/Visual Note/);

  await search.fill("has:image:構成図");
  await expect.element(options).toHaveLength(1);
  await expect.element(options).toMatchTextContent(/Visual Note/);

  await search.fill('has:image:"設計メモ"');
  await expect.element(options).toHaveLength(1);
  await expect.element(options).toMatchTextContent(/Visual Note/);

  await search.fill("has:code");
  await expect.element(options).toHaveLength(1);
  await expect.element(options).toMatchTextContent(/Code Note/);

  await search.fill("has:code:ts");
  await expect.element(options).toHaveLength(1);
  await expect.element(options).toMatchTextContent(/Code Note/);

  await search.fill("has:code:python");
  await expect.element(options).toHaveLength(0);

  await search.fill("has:image:構成図");
  await dialog.getByRole("button", { name: "絞り込み", exact: true }).click();
  const imageToggle = dialog.getByRole("button", { name: "画像", exact: true });
  const codeToggle = dialog.getByRole("button", { name: "コード", exact: true });
  const removeImageChip = dialog.getByRole("button", {
    name: "画像:構成図 を解除",
    exact: true,
  });
  await expect.element(removeImageChip).toBeVisible();

  await imageToggle.click();
  await expect.element(search).toHaveValue("has:image:構成図 has:image");
  await expect.element(imageToggle).toHaveAttribute("aria-pressed", "true");
  await expect.element(options).toHaveLength(1);
  await expect.element(options).toMatchTextContent(/Visual Note/);

  await imageToggle.click();
  await expect.element(search).toHaveValue("has:image:構成図");
  await expect.element(imageToggle).toHaveAttribute("aria-pressed", "false");

  await removeImageChip.click();
  await expect.element(search).toHaveValue("");
  await expect.element(options).toHaveLength(5);

  await imageToggle.click();
  await expect.element(search).toHaveValue("has:image");
  await expect.element(options).toHaveLength(1);
  await expect.element(options).toMatchTextContent(/Visual Note/);

  await codeToggle.click();
  await expect.element(search).toHaveValue("has:image has:code");
  await expect.element(options).toHaveLength(0);

  await imageToggle.click();
  await expect.element(search).toHaveValue("has:code");
  await expect.element(options).toHaveLength(1);
  await expect.element(options).toMatchTextContent(/Code Note/);

  await codeToggle.click();
  await expect.element(search).toHaveValue("");
  await expect.element(options).toHaveLength(5);
  await userEvent.keyboard("{Escape}");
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
  const ws1Id = activeWorkspaceId();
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
    const wsId = activeWorkspaceId();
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

it("preserves non-favorite MRU page order across dialog toggles and AppShell re-renders, and clears it on session invalidation", async () => {
  await workspace();
  const wsId = activeWorkspaceId();
  const pages = [
    {
      ...createItem(),
      id: "00000000-0000-4000-8000-000000000101",
      title: "Page One",
      favorite: false,
      order: 1,
    },
    {
      ...createItem(),
      id: "00000000-0000-4000-8000-000000000102",
      title: "Page Two",
      favorite: false,
      order: 2,
    },
    {
      ...createItem(),
      id: "00000000-0000-4000-8000-000000000103",
      title: "Page Three",
      favorite: false,
      order: 3,
    },
    {
      ...createItem(),
      id: "00000000-0000-4000-8000-000000000104",
      title: "Page Four",
      favorite: false,
      order: 4,
    },
  ];
  const baseSession = {
    userId: initial.bundle.id,
    deviceId: "device-primary",
    approved: true,
    csrfToken: "csrf-1",
    expiresAt: Date.now() + 60_000,
  };
  flushSync(() => {
    useVault.setState({
      workspaceId: wsId,
      items: pages,
      selected: pages[2].id,
      session: baseSession,
    });
  });

  // Visit non-favorite pages in non-hierarchy order: Three -> One -> Four -> Two
  for (const target of [pages[0], pages[3], pages[1]]) {
    flushSync(() => {
      useVault.setState({ selected: target.id });
    });
  }

  // Trigger unrelated AppShell re-renders (Quick Open open/close, theme toggle, Settings open/close)
  await userEvent.keyboard("{Control>}k{/Control}");
  const dialog = page.getByRole("dialog", { name: "ページへ移動" });
  await expect.element(dialog).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(dialog).not.toBeInTheDocument();

  await page.getByRole("button", { name: "テーマ切り替え", exact: true }).click();
  await page.getByRole("button", { name: "設定とセキュリティ", exact: true }).click();
  await expect.element(page.getByRole("dialog", { name: "設定とセキュリティ" })).toBeVisible();
  await userEvent.keyboard("{Escape}");

  // Reopen Quick Open: MRU order (Four -> One -> Three, then current Two) must survive
  await userEvent.keyboard("{Control>}k{/Control}");
  await expect.element(dialog).toBeVisible();
  const list = page.getByRole("listbox", { name: "移動先のページ" });
  const options = list.getByRole("option");
  await expect.element(options).toHaveLength(4);
  await expect.element(options.nth(0)).toMatchTextContent(/Page Four/);
  await expect.element(options.nth(1)).toMatchTextContent(/Page One/);
  await expect.element(options.nth(2)).toMatchTextContent(/Page Three/);
  await expect.element(options.nth(3)).toMatchTextContent(/Page Two/);

  // Same user deviceId change closes Quick Open and clears MRU synchronously
  flushSync(() => {
    useVault.setState({
      session: { ...baseSession, deviceId: "device-secondary" },
    });
  });
  await expect.element(dialog).not.toBeInTheDocument();
  await userEvent.keyboard("{Control>}k{/Control}");
  await expect.element(dialog).toBeVisible();
  await expect.element(options.nth(0)).toMatchTextContent(/Page One/);
  await expect.element(options.nth(1)).toMatchTextContent(/Page Two/);
  await expect.element(options.nth(2)).toMatchTextContent(/Page Three/);
  await expect.element(options.nth(3)).toMatchTextContent(/Page Four/);
  await userEvent.keyboard("{Escape}");

  // Rebuild MRU then revoke approval (approved true -> false) while phase stays open
  flushSync(() => {
    useVault.setState({ selected: pages[3].id });
  });
  flushSync(() => {
    useVault.setState({ selected: pages[0].id });
  });
  await userEvent.keyboard("{Control>}k{/Control}");
  await expect.element(dialog).toBeVisible();
  await expect.element(options.nth(0)).toMatchTextContent(/Page Four/);

  flushSync(() => {
    useVault.setState({
      session: { ...baseSession, deviceId: "device-secondary", approved: false },
    });
  });
  await expect.element(dialog).not.toBeInTheDocument();
  await userEvent.keyboard("{Control>}k{/Control}");
  await expect.element(dialog).toBeVisible();
  await expect.element(options.nth(0)).toMatchTextContent(/Page One/);
  await expect.element(options.nth(1)).toMatchTextContent(/Page Two/);
  await expect.element(options.nth(2)).toMatchTextContent(/Page Three/);
  await expect.element(options.nth(3)).toMatchTextContent(/Page Four/);
});

it("searches and executes commands via '>' prefix and mixed page/command sections", async () => {
  const { a } = await workspace();
  const titleInput = page.getByLabelText("ページタイトル");
  await titleInput.click();

  // '>' command mode toggles theme and restores focus to the previous element
  await userEvent.keyboard("{Control>}k{/Control}");
  const dialog = page.getByRole("dialog", { name: "ページへ移動" });
  const search = page.getByRole("combobox", { name: "移動先のページを検索" });
  await search.fill("> テーマ");
  const list = page.getByRole("listbox", { name: "移動先のページ" });
  await expect.element(list.getByRole("option", { name: "ダークテーマに切り替え" })).toBeVisible();
  await userEvent.keyboard("{Enter}");
  await expect.element(dialog).not.toBeInTheDocument();
  expect(localStorage.getItem("veylo-theme")).toBe("dark");
  await expect.element(titleInput).toHaveFocus();

  // Full-width '＞' toggles page lock and hides delete command while locked
  await userEvent.keyboard("{Control>}k{/Control}");
  await search.fill("＞ページをロック");
  await expect.element(list.getByRole("option", { name: "ページをロック" })).toBeVisible();
  await userEvent.keyboard("{Enter}");
  await expect.element(dialog).not.toBeInTheDocument();
  await expect.element(page.getByTestId("page-lock-badge")).toBeVisible();
  expect(useVault.getState().items.find((item) => item.id === a.id)?.locked).toBe(true);

  await userEvent.keyboard("{Control>}k{/Control}");
  await search.fill("> ゴミ箱");
  await expect.element(list.getByRole("option", { name: "ゴミ箱を開く" })).toBeVisible();
  await expect
    .element(list.getByRole("option", { name: "ページをゴミ箱へ移動" }))
    .not.toBeInTheDocument();

  // Unlock page via command palette
  await search.fill("> ロックを解除");
  await expect.element(list.getByRole("option", { name: "ページのロックを解除" })).toBeVisible();
  await userEvent.keyboard("{Enter}");
  await expect.element(page.getByTestId("page-lock-badge")).not.toBeInTheDocument();
  expect(useVault.getState().items.find((item) => item.id === a.id)?.locked).toBe(false);

  // Regular query without '>' separates matching pages and commands into groups
  await save({ ...a, title: "設定ガイド" });
  await userEvent.keyboard("{Control>}k{/Control}");
  await search.fill("設定");
  const pageGroup = list.getByRole("group", { name: "ページ" });
  const commandGroup = list.getByRole("group", { name: "コマンド" });
  await expect.element(pageGroup.getByRole("option", { name: /設定ガイド/ })).toBeVisible();
  await expect
    .element(commandGroup.getByRole("option", { name: "設定とセキュリティを開く" }))
    .toBeVisible();
  await commandGroup.getByRole("option", { name: "設定とセキュリティを開く" }).click();
  const settingsDialog = page.getByRole("dialog", { name: "設定とセキュリティ" });
  await expect.element(settingsDialog).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(settingsDialog).not.toBeInTheDocument();
  await expect.element(titleInput).toHaveFocus();

  // Open Markdown export dialog via command palette
  await userEvent.keyboard("{Control>}k{/Control}");
  await search.fill("> markdown");
  await list.getByRole("option", { name: "Markdownを書き出す" }).click();
  const markdownDialog = page.getByRole("dialog", { name: "Markdownを書き出す" });
  await expect.element(markdownDialog).toBeVisible();
  await markdownDialog.getByRole("button", { name: "キャンセル", exact: true }).click();
  await expect.element(markdownDialog).not.toBeInTheDocument();

  // Open Trash dialog via command palette
  await userEvent.keyboard("{Control>}k{/Control}");
  await search.fill("> ごみばこ");
  await list.getByRole("option", { name: "ゴミ箱を開く" }).click();
  const trashDialog = page.getByRole("dialog", { name: "ゴミ箱" });
  await expect.element(trashDialog).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(trashDialog).not.toBeInTheDocument();

  // Create a new page via command palette and focus its title
  const beforeCount = useVault.getState().items.length;
  await userEvent.keyboard("{Control>}k{/Control}");
  await search.fill("> 新しいページ");
  await userEvent.keyboard("{Enter}");
  await expect.element(dialog).not.toBeInTheDocument();
  await expect.poll(() => useVault.getState().items.length).toBe(beforeCount + 1);
  await expect.element(page.getByLabelText("ページタイトル")).toHaveValue("無題のページ");
  await expect.element(page.getByLabelText("ページタイトル")).toHaveFocus();

  // Non-matching command query announces empty command message
  await userEvent.keyboard("{Control>}k{/Control}");
  await search.fill("> 存在しないコマンド");
  await expect
    .element(dialog.getByRole("status", { name: "検索結果" }))
    .toHaveTextContent("該当するコマンドが見つかりません");
  await userEvent.keyboard("{Escape}");
});

it("enforces read-only, shared workspace, and personal workspace command permissions", async () => {
  await workspace();
  const wsId = activeWorkspaceId();
  const baseSession = {
    userId: initial.bundle.id,
    deviceId: "device-1",
    approved: true,
    csrfToken: "csrf-1",
    expiresAt: Date.now() + 60_000,
  };

  const sharedAccess = {
    vaultId: wsId,
    keyVersion: 1,
    wrappedKey: { v: 1 as const, iv: "iv", data: "data" },
  };

  // Viewer workspace hides write/delete/import/share commands while allowing read/app commands
  flushSync(() => {
    useVault.setState({
      session: baseSession,
      workspaces: [
        {
          id: wsId,
          ownerId: crypto.randomUUID(),
          name: "Viewer Shared",
          metadata: null,
          access: sharedAccess,
          role: "viewer",
        },
      ],
      workspaceId: wsId,
    });
  });

  await expect.element(page.getByRole("button", { name: "今日のノート" })).not.toBeInTheDocument();
  const selected = useVault.getState().selected;
  await userEvent.keyboard("{Control>}{Shift>}y{/Shift}{/Control}");
  expect(useVault.getState().selected).toBe(selected);
  await userEvent.keyboard("{Control>}k{/Control}");
  const dialog = page.getByRole("dialog", { name: "ページへ移動" });
  const search = page.getByRole("combobox", { name: "移動先のページを検索" });
  const list = page.getByRole("listbox", { name: "移動先のページ" });
  await search.fill(">");
  await expect.element(list.getByRole("option", { name: "Markdownを書き出す" })).toBeVisible();
  await expect.element(list.getByRole("option", { name: "ゴミ箱を開く" })).toBeVisible();
  await expect
    .element(list.getByRole("option", { name: "共有ワークスペースの設定を開く" }))
    .toBeVisible();
  await expect
    .element(list.getByRole("option", { name: "新しいページを作成" }))
    .not.toBeInTheDocument();
  await expect
    .element(list.getByRole("option", { name: "ページをロック" }))
    .not.toBeInTheDocument();
  await expect
    .element(list.getByRole("option", { name: "ページをゴミ箱へ移動" }))
    .not.toBeInTheDocument();
  await expect
    .element(list.getByRole("option", { name: "Markdown・Obsidian・Notionからインポート" }))
    .not.toBeInTheDocument();
  await expect
    .element(list.getByRole("option", { name: "閲覧リンクを管理" }))
    .not.toBeInTheDocument();
  await userEvent.keyboard("{Escape}");

  // Shared editable workspace allows creation/locking but keeps personal-only share link hidden
  const sharedWsId = crypto.randomUUID();
  flushSync(() => {
    useVault.setState({
      session: baseSession,
      workspaces: [
        {
          id: sharedWsId,
          ownerId: initial.bundle.id,
          name: "Team Editable",
          metadata: null,
          access: { ...sharedAccess, vaultId: sharedWsId },
          role: "editor",
        },
      ],
      workspaceId: sharedWsId,
    });
  });

  await userEvent.keyboard("{Control>}k{/Control}");
  await search.fill(">");
  await expect.element(list.getByRole("option", { name: "新しいページを作成" })).toBeVisible();
  await expect.element(list.getByRole("option", { name: "ページをロック" })).toBeVisible();
  await expect
    .element(list.getByRole("option", { name: "共有ワークスペースの設定を開く" }))
    .toBeVisible();
  await expect
    .element(list.getByRole("option", { name: "閲覧リンクを管理" }))
    .not.toBeInTheDocument();
  await userEvent.keyboard("{Escape}");

  // Personal approved workspace exposes share-link management
  flushSync(() => {
    useVault.setState({
      session: baseSession,
      workspaces: [
        {
          id: wsId,
          ownerId: initial.bundle.id,
          name: "Personal",
          metadata: null,
        },
      ],
      workspaceId: wsId,
    });
  });

  await userEvent.keyboard("{Control>}k{/Control}");
  await search.fill(">");
  await expect.element(list.getByRole("option", { name: "閲覧リンクを管理" })).toBeVisible();
  await expect
    .element(list.getByRole("option", { name: "ワークスペースの設定を開く" }))
    .toBeVisible();
  await expect.element(dialog).toBeVisible();
  await userEvent.keyboard("{Escape}");
});

function activeWorkspaceId() {
  return useVault.getState().workspaceId ?? initial.bundle.vaults[0].id;
}

it("opens shortcut help outside text input and restores focus on Escape", async () => {
  await workspace();
  const dialog = page.getByRole("dialog", { name: "キーボードショートカット" });
  await page.getByLabelText("ページタイトル").click();
  await userEvent.keyboard("?");
  await expect.element(dialog).not.toBeInTheDocument();
  const trigger = page.getByRole("button", { name: "ページへ移動", exact: true });
  trigger.element().focus();
  await userEvent.keyboard("?");
  await expect.element(dialog).toBeVisible();
  await expect.element(dialog.getByText("Ctrl+Shift+Y")).toBeVisible();
  await expect.element(dialog.getByText("Ctrl+D")).toBeVisible();
  await expect.element(dialog.getByText("Ctrl+H")).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(trigger).toHaveFocus();
});

it("shows Command and Option shortcuts on macOS", async () => {
  const platform = vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Macintosh");
  try {
    await workspace();
    page.getByRole("button", { name: "ページへ移動", exact: true }).element().focus();
    await userEvent.keyboard("?");
    const dialog = page.getByRole("dialog", { name: "キーボードショートカット" });
    await expect.element(dialog.getByText("⌘D")).toBeVisible();
    await expect.element(dialog.getByText("⌘⌥F")).toBeVisible();
    await userEvent.keyboard("{Escape}");
  } finally {
    platform.mockRestore();
  }
});

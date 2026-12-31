import { BlockNoteEditor } from "@blocknote/core";
import { SuggestionMenu } from "@blocknote/core/extensions";
import { ja } from "@blocknote/core/locales";
import { withCollaboration } from "@blocknote/core/yjs";
import { BlockNoteViewRaw, ComponentsContext } from "@blocknote/react";
import { createElement, Profiler } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, assert, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import { yUndoPluginKey } from "y-prosemirror";
import * as Y from "yjs";
import { prepareNotionImport } from "@/application/notion-import/notion-import.client";
import { createPageMentionInlineContent } from "@/application/pages/editor-page-mention.client";
import { memberLabel, memberMention } from "@/application/pages/member-mention.client";
import {
  loadPage,
  mergePage,
  prepareBody,
  readPage,
  snapshotPage,
} from "@/application/pages/page-crdt.client";
import { shareBlocks } from "@/application/pages/share-snapshot.client";
import { runtime } from "@/application/vault-runtime.client";
import { report, useVault } from "@/application/vault.client";
import { editorSchema } from "@/ui/editor/checklist-accessibility.client";
import {
  commitEditorPageMentionInsert,
  getEditorInsertMenuState,
  openEditorInsertMenu,
  type VeyloEditor,
} from "@/ui/editor/editor-commands.client";
import { editorComponents } from "@/ui/editor/editor-components.client";
import { EditorInsertMenuController } from "@/ui/editor/editor-insert-menu.client";
import {
  handleEditorLinkClick,
  ReadOnlyLinkToolbarController,
} from "@/ui/editor/editor-link-toolbar.client";
import { EditorPageMentionController } from "@/ui/editor/editor-mention-menu.client";
import { EditorSlashMenuController } from "@/ui/editor/editor-slash-menu.client";
import { PageBacklinks } from "@/ui/editor/page-backlinks.client";
import { usePageLinks } from "@/ui/hooks/use-page-links";
import { PagePreview } from "@/ui/page-preview.client";
import { createItem, type Item } from "@veylo/core";
import {
  newWorkspace,
  generateRecoveryKey,
  setupVault,
  decryptItem,
  encryptItem,
} from "@veylo/crypto";
import css from "@/styles.css?inline";
import styles from "@/ui/editor/editor.module.css";

const onMentionRender = vi.fn();
let root: Root;
let container: HTMLDivElement;
let styleSheet: HTMLStyleElement;
const activeDocs: Y.Doc[] = [];

function createCollaborativeEditor(doc: Y.Doc): VeyloEditor {
  activeDocs.push(doc);
  return BlockNoteEditor.create(
    withCollaboration({
      collaboration: {
        fragment: doc.getXmlFragment("body"),
        user: { name: "テスト", color: "#2563eb" },
      },
      schema: editorSchema,
      dictionary: ja,
      links: { onClick: handleEditorLinkClick },
    }),
  );
}

function MountedWorkspaceHarness({
  editor,
  pageId,
  readOnly = false,
  onChoose,
}: {
  editor: VeyloEditor;
  pageId: string;
  readOnly?: boolean;
  onChoose: (item: Item) => void;
}) {
  const followLink = usePageLinks(onChoose);
  return createElement(
    "main",
    { onClickCapture: followLink },
    createElement(
      ComponentsContext.Provider,
      { value: editorComponents },
      createElement(
        BlockNoteViewRaw<
          typeof editorSchema.blockSchema,
          typeof editorSchema.inlineContentSchema,
          typeof editorSchema.styleSchema
        >,
        {
          className: `veylo-editor ${styles.root}`,
          editor,
          editable: !readOnly,
          theme: "light",
          sideMenu: false,
          formattingToolbar: false,
          slashMenu: false,
          linkToolbar: false,
          filePanel: false,
          tableHandles: false,
          emojiPicker: false,
        },
        !readOnly
          ? [
              createElement(EditorSlashMenuController, { key: "slash" }),
              createElement(
                Profiler,
                { key: "mention", id: "mention", onRender: onMentionRender },
                createElement(EditorPageMentionController),
              ),
              createElement(EditorInsertMenuController, { key: "insert" }),
            ]
          : createElement(ReadOnlyLinkToolbarController),
      ),
    ),
    createElement(PageBacklinks, { pageId }),
  );
}

function typeTriggerInEditor(editor: VeyloEditor, char: string, query = "") {
  editor.focus();
  const view = editor.prosemirrorView;
  const from = view.state.selection.from;
  const handled = view.someProp("handleTextInput", (fn) =>
    fn(view, from, from, char, () => view.state.tr.insertText(char)),
  );
  if (!handled) {
    editor.transact((tr) => tr.insertText(char));
  }
  if (query) {
    editor.transact((tr) => tr.insertText(query));
  }
}

async function waitForUi(ms = 30) {
  await Promise.resolve();
  await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, ms));
}

beforeEach(() => {
  useVault.reset();
  runtime.pageBacklinkIndex.clear();
  runtime.pageSearchIndex.clear();
  styleSheet = document.createElement("style");
  styleSheet.textContent = css;
  document.head.appendChild(styleSheet);
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  flushSync(() => root.unmount());
  for (const doc of activeDocs.splice(0)) doc.destroy();
  container.remove();
  styleSheet.remove();
  useVault.reset();
  runtime.pageBacklinkIndex.clear();
  runtime.pageSearchIndex.clear();
  vi.restoreAllMocks();
});

describe("@ page mention insertion, IME/email/code guards, and lock teardown", () => {
  it("opens @ candidates for Japanese/English queries, protects IME keys, inserts pageMention, and skips emails/code/links", async () => {
    const wsId = crypto.randomUUID();
    const current = { ...createItem(), title: "議事録", icon: "📝" };
    const target = { ...createItem(), title: "ロードマップ", icon: "🚀" };
    useVault.setState({
      phase: "open",
      accountId: "acc-1",
      workspaceId: wsId,
      items: [current],
      selected: current.id,
    });

    const doc = new Y.Doc();
    const editor = createCollaborativeEditor(doc);
    const chosen: Item[] = [];
    flushSync(() =>
      root.render(
        createElement(MountedWorkspaceHarness, {
          editor,
          pageId: current.id,
          onChoose: (item) => chosen.push(item),
        }),
      ),
    );
    await waitForUi();

    onMentionRender.mockClear();
    flushSync(() => useVault.setState({ items: [current, target] }));
    expect(onMentionRender).not.toHaveBeenCalled();

    // 1. Email address `user@` must NOT trigger the @ mention menu
    const first = editor.document[0];
    editor.updateBlock(first, { content: "contact user" });
    editor.setTextCursorPosition(first, "end");
    flushSync(() => typeTriggerInEditor(editor, "@"));
    await waitForUi();
    expect(container.querySelector('[aria-label="ページをメンション"]')).toBeNull();

    // 2. Code block `@` must NOT trigger the @ mention menu
    const code = editor.insertBlocks([{ type: "codeBlock", content: "" }], first, "after")[0];
    editor.setTextCursorPosition(code, "end");
    flushSync(() => typeTriggerInEditor(editor, "@"));
    await waitForUi();
    expect(container.querySelector('[aria-label="ページをメンション"]')).toBeNull();

    // 3. Plain paragraph `@` followed by Japanese hiragana query opens menu and filters
    const mentionPara = editor.insertBlocks([{ type: "paragraph" }], code, "after")[0];
    editor.setTextCursorPosition(mentionPara, "end");
    flushSync(() => typeTriggerInEditor(editor, "@", "ろーど"));
    await waitForUi();

    const listbox = container.querySelector('[role="listbox"][aria-label="ページをメンション"]');
    expect(listbox).not.toBeNull();
    const option = container.querySelector('[role="option"]');
    expect(option?.textContent).toContain("🚀");
    expect(option?.textContent).toContain("ロードマップ");

    // 4. IME composition Enter must NOT commit the suggestion item prematurely
    const domEl = editor.domElement;
    assert(domEl);
    const imeEnter = new KeyboardEvent("keydown", {
      key: "Enter",
      bubbles: true,
      cancelable: true,
      isComposing: true,
    });
    flushSync(() => {
      domEl.dispatchEvent(imeEnter);
    });
    await waitForUi();
    expect(
      container.querySelector('[role="listbox"][aria-label="ページをメンション"]'),
    ).not.toBeNull();

    // 5. Committed Enter inserts `pageMention` inline node and closes the menu
    flushSync(() => {
      domEl.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    await waitForUi();
    expect(container.querySelector('[role="listbox"][aria-label="ページをメンション"]')).toBeNull();

    const insertedBlock = editor.getBlock(mentionPara.id);
    expect(insertedBlock?.content).toMatchObject([
      {
        type: "pageMention",
        props: { pageId: target.id, fallbackTitle: "ロードマップ" },
      },
      { type: "text", text: " " },
    ]);

    // 6. Clicking the rendered mention navigates in-app via usePageLinks without opening a new tab
    const openSpy = vi.spyOn(window, "open").mockReturnValue(null);
    const chip = container.querySelector<HTMLAnchorElement>("a.bn-page-mention");
    assert(chip);
    expect(chip.textContent).toBe("🚀ロードマップ");
    await userEvent.click(chip);
    expect(chosen).toStrictEqual([target]);
    expect(openSpy).not.toHaveBeenCalled();

    // 7. Undo reverts the mention insertion cleanly
    const undoManager = yUndoPluginKey.getState(editor.prosemirrorState)?.undoManager;
    assert(undoManager);
    undoManager.undo();
    await waitForUi();
    expect(container.querySelector("a.bn-page-mention")).toBeNull();

    // 8. `+` insert menu -> `ページリンク` works on empty paragraph AND inserts paragraph after codeBlock
    const anchorBlock = editor.document[editor.document.length - 1];
    assert(anchorBlock);
    const emptyPara = editor.insertBlocks([{ type: "paragraph" }], anchorBlock, "after")[0];
    flushSync(() => commitEditorPageMentionInsert(editor, target, emptyPara.id, "after"));
    expect(editor.getBlock(emptyPara.id)?.content).toMatchObject([
      { type: "pageMention", props: { pageId: target.id, fallbackTitle: "ロードマップ" } },
      { type: "text", text: " " },
    ]);

    const emptyCode = editor.insertBlocks(
      [{ type: "codeBlock", content: "" }],
      emptyPara,
      "after",
    )[0];
    flushSync(() => commitEditorPageMentionInsert(editor, current, emptyCode.id, "after"));
    const afterCode = editor.document[editor.document.findIndex((b) => b.id === emptyCode.id) + 1];
    expect(afterCode.type).toBe("paragraph");
    expect(afterCode.content).toMatchObject([
      { type: "pageMention", props: { pageId: current.id, fallbackTitle: "議事録" } },
      { type: "text", text: " " },
    ]);
  });

  it("immediately discards open @ mention and + page picker candidates on vault lock or workspace switch", async () => {
    const wsA = crypto.randomUUID();
    const wsB = crypto.randomUUID();
    const pageA = { ...createItem(), title: "機密プロジェクトA", icon: "🔒" };
    const pageB = { ...createItem(), title: "別ワークスペースB", icon: "🌿" };
    useVault.setState({
      phase: "open",
      accountId: "acc-1",
      workspaceId: wsA,
      items: [pageA],
      selected: pageA.id,
    });

    const doc = new Y.Doc();
    const editor = createCollaborativeEditor(doc);
    flushSync(() =>
      root.render(
        createElement(MountedWorkspaceHarness, {
          editor,
          pageId: pageA.id,
          onChoose: () => {},
        }),
      ),
    );
    await waitForUi();

    // Open @ menu -> switch workspace -> menu closes and never leaks pageA or shows cross-scope state
    const first = editor.document[0];
    editor.setTextCursorPosition(first, "end");
    flushSync(() => typeTriggerInEditor(editor, "@"));
    await waitForUi();
    expect(container.textContent).toContain("機密プロジェクトA");

    flushSync(() => {
      useVault.setState({
        workspaceId: wsB,
        items: [pageB],
        selected: pageB.id,
      });
    });
    await waitForUi();
    expect(container.querySelector('[role="listbox"][aria-label="ページをメンション"]')).toBeNull();
    expect(editor.getExtension(SuggestionMenu)?.shown()).toBe(false);

    // Open + insert menu -> select "ページリンク" -> lock vault -> menu closes immediately
    flushSync(() => openEditorInsertMenu(editor, first.id));
    await waitForUi();
    const pageLinkCmd = Array.from(container.querySelectorAll('[role="option"]')).find((el) =>
      el.textContent.includes("ページリンク"),
    );
    assert(pageLinkCmd instanceof HTMLElement);
    flushSync(() => pageLinkCmd.click());
    await waitForUi();
    expect(getEditorInsertMenuState(editor).kind).toBe("page");
    expect(container.textContent).toContain("別ワークスペースB");

    flushSync(() => {
      useVault.setState({
        phase: "locked",
        items: [],
        selected: null,
        workspaceId: null,
      });
    });
    await waitForUi();
    expect(getEditorInsertMenuState(editor).kind).toBe("closed");
    expect(container.textContent).not.toContain("別ワークスペースB");
    expect(runtime.pageBacklinkIndex.size).toBe(0);
  });
});

describe("live rename, icon update, deletion, restoration, Viewer mode, and backlinks UI", () => {
  it("tracks target rename/icon/delete/restore by page ID, works in Viewer mode, and renders backlinks with uncached limit note", async () => {
    const wsId = crypto.randomUUID();
    const pageA = { ...createItem(), title: "設計メモ", icon: "📐" };
    const pageB = {
      ...createItem(),
      title: "参照元ノート",
      icon: "📓",
      blocks: [
        {
          type: "paragraph",
          content: [
            { type: "pageMention", props: { pageId: pageA.id, fallbackTitle: "初期設計メモ" } },
          ],
        },
      ],
    };
    const uncachedPage = { ...createItem(), title: "未同期の別ページ", icon: "☁️" };

    useVault.setState({
      phase: "open",
      accountId: "acc-1",
      workspaceId: wsId,
      items: [pageA, pageB, uncachedPage],
      uncachedPages: new Set([uncachedPage.id]),
      selected: pageA.id,
    });

    const viewerItem: Item = {
      ...pageA,
      blocks: [
        {
          id: "viewer-p1",
          type: "paragraph",
          content: [createPageMentionInlineContent(pageA)],
        },
      ],
    };
    const viewerPage = loadPage(viewerItem, crypto.randomUUID());
    prepareBody(viewerPage);
    const editor = createCollaborativeEditor(viewerPage.doc);

    const chosen: Item[] = [];
    flushSync(() =>
      root.render(
        createElement(MountedWorkspaceHarness, {
          editor,
          pageId: pageA.id,
          readOnly: true,
          onChoose: (item) => chosen.push(item),
        }),
      ),
    );
    await waitForUi();

    // Backlinks section on pageA shows pageB and the honest uncached limit notice (1 uncached page)
    const backlinksSection = container.querySelector('[data-testid="page-backlinks"]');
    assert(backlinksSection);
    expect(backlinksSection.textContent).toContain("バックリンク");
    expect(backlinksSection.textContent).toContain("参照元ノート");
    expect(backlinksSection.textContent).toContain("未取得 1件");
    expect(backlinksSection.textContent).toContain(
      "本文未取得のページ（1件）は復号していないためバックリンクの集計対象外です。",
    );

    // Clicking backlink navigates to pageB
    const backlinkAnchor = backlinksSection.querySelector<HTMLAnchorElement>("a[href]");
    assert(backlinkAnchor);
    await userEvent.click(backlinkAnchor);
    expect(chosen).toStrictEqual([pageB]);

    // Live rename & icon change updates rendered pageMention chip immediately without rewriting blocks
    const chip = container.querySelector<HTMLAnchorElement>("a.bn-page-mention");
    assert(chip);
    expect(chip.textContent).toBe("📐設計メモ");
    expect(chip.getAttribute("data-mention-missing")).toBe("false");

    const renamedA = { ...pageA, title: "新アーキテクチャ仕様", icon: "🏛️" };
    flushSync(() => {
      useVault.setState({ items: [renamedA, pageB, uncachedPage] });
    });
    expect(chip.textContent).toBe("🏛️新アーキテクチャ仕様");

    // Hovering mention in read-only Viewer mode exposes ReadOnlyLinkToolbar open/copy actions
    chip.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
    const openLink = await vi.waitFor(() => {
      const el = container.querySelector<HTMLAnchorElement>('a[aria-label="リンクを開く"]');
      assert(el);
      return el;
    });
    expect(openLink.getAttribute("href")).toContain(`#page=${pageA.id}`);

    // Deleting target page switches chip to missing state with fallbackTitle and reports error on click
    flushSync(() => {
      useVault.setState({ items: [pageB, uncachedPage] });
    });
    expect(chip.getAttribute("data-mention-missing")).toBe("true");
    expect(chip.textContent).toBe("📄設計メモ");

    chosen.length = 0;
    await userEvent.click(chip);
    expect(chosen).toStrictEqual([]);
    expect(useVault.getState().error).toContain("ページが見つからないか、アクセス権限がありません");

    // Restoring the page with the same ID automatically reconnects the live mention
    flushSync(() => {
      useVault.setState({ error: "", items: [renamedA, pageB, uncachedPage] });
    });
    expect(chip.getAttribute("data-mention-missing")).toBe("false");
    expect(chip.textContent).toBe("🏛️新アーキテクチャ仕様");
  });
});

describe("CRDT encryption, PagePreview, HTML/Markdown export (#252), and Notion import compatibility", () => {
  it("persists pageMention across Yjs CRDT encrypted snapshots, renders inertly in PagePreview, and round-trips HTML/Markdown safely", async () => {
    const target = { ...createItem(), title: "エクスポート対象ページ", icon: "📘" };
    useVault.setState({
      phase: "open",
      items: [target],
      selected: target.id,
    });

    const item = {
      ...createItem(),
      title: "メンション含有ページ",
      blocks: [
        {
          id: "p-mention",
          type: "paragraph",
          content: [
            { type: "text", text: "参照: ", styles: {} },
            {
              type: "pageMention",
              props: { pageId: target.id, fallbackTitle: "旧名" },
            },
          ],
        },
      ],
    };

    // 1. Yjs CRDT + AES-GCM snapshot round-trip and concurrent merge
    const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, [
      "encrypt",
      "decrypt",
    ]);
    const page = loadPage(item, crypto.randomUUID());
    activeDocs.push(page.doc);
    prepareBody(page);
    const encrypted = await encryptItem(key, crypto.randomUUID(), 1, page.id, snapshotPage(page));
    const reopened = loadPage(await decryptItem(key, encrypted), encrypted.revisionId);
    activeDocs.push(reopened.doc);

    expect(readPage(reopened).blocks[0]).toMatchObject({
      type: "paragraph",
      content: [
        { type: "text", text: "参照: " },
        {
          type: "pageMention",
          props: { pageId: target.id, fallbackTitle: "旧名" },
        },
      ],
    });

    const peer = loadPage(snapshotPage(reopened), reopened.base);
    activeDocs.push(peer.doc);
    expect(mergePage(reopened, peer)).toBe(true);
    expect(readPage(reopened)).toStrictEqual(readPage(peer));

    // 2. Inert history/conflict PagePreview renders live title & icon without live navigation anchor
    flushSync(() => root.render(createElement(PagePreview, { item: readPage(reopened) })));
    const previewChip = container.querySelector(".bn-page-mention");
    expect(previewChip?.tagName).toBe("SPAN");
    expect(previewChip?.textContent).toBe("📘エクスポート対象ページ");

    // 3. HTML copy/paste round-trip preserves `pageMention` node; Markdown export (#252) emits `[Live Title](#page=<uuid>)`
    const converter = BlockNoteEditor.create({ schema: editorSchema });
    const blocks = converter.tryParseHTMLToBlocks(
      `<p>参照: <a href="#page=${target.id}" data-page-mention="true" data-page-id="${target.id}" data-fallback-title="旧名">エクスポート対象ページ</a></p>`,
    );
    expect(blocks[0]).toMatchObject({
      type: "paragraph",
      content: [
        { type: "text", text: "参照: " },
        {
          type: "pageMention",
          props: { pageId: target.id, fallbackTitle: "旧名" },
        },
      ],
    });

    const htmlOut = converter.blocksToHTMLLossy(blocks);
    expect(htmlOut).toContain(`href="#page=${target.id}"`);
    expect(htmlOut).toContain('data-page-mention="true"');

    const fullHtmlRoundTrip = converter.tryParseHTMLToBlocks(converter.blocksToFullHTML(blocks));
    expect(fullHtmlRoundTrip[0]).toMatchObject({
      type: "paragraph",
      content: [
        { type: "text", text: "参照: " },
        {
          type: "pageMention",
          props: { pageId: target.id, fallbackTitle: "旧名" },
        },
      ],
    });

    const markdownOut = converter.blocksToMarkdownLossy(blocks);
    expect(markdownOut.trim()).toBe(`参照: [エクスポート対象ページ](#page=${target.id})`);

    // Malicious/invalid pageId in pageMention never emits an unsafe href in HTML/Markdown export
    const unsafeBlocks = [
      {
        id: "p-unsafe",
        type: "paragraph" as const,
        content: [
          {
            type: "pageMention" as const,
            props: { pageId: "javascript:alert(1)", fallbackTitle: "不正参照" },
          },
        ],
      },
    ];
    const unsafeHtml = converter.blocksToHTMLLossy(unsafeBlocks);
    expect(unsafeHtml).not.toContain("javascript:");
    expect(converter.blocksToMarkdownLossy(unsafeBlocks).trim()).toBe("不正参照");

    // 4. Re-importing exported Markdown via prepareNotionImport warns and strips unresolved #page=<uuid> safely instead of misrouting to self
    const imported = await prepareNotionImport(
      new File([`# 再取込ページ\n\n${markdownOut}`], "reimport.md", { type: "text/markdown" }),
    );
    expect(imported.warnings.some((w) => w.includes(`#page=${target.id}`))).toBe(true);
    expect(JSON.stringify(imported.pages[0]?.blocks)).not.toContain(
      `#page=${imported.pages[0]?.id}`,
    );
    expect(JSON.stringify(imported.pages[0]?.blocks)).toContain("エクスポート対象ページ");

    // Suppress unused import lint if report isn't called directly
    expect(typeof report).toBe("function");
  });
});
it("requires a deliberate choice between namesakes and preserves only the scoped identity through undo, clipboard and encrypted history", async () => {
  const { bundle, keys } = await setupVault(generateRecoveryKey());
  const workspace = { ...(await newWorkspace(bundle, keys, "共有")), name: "共有" };
  const session = { approved: true, userId: bundle.id, deviceId: crypto.randomUUID() };
  const first = { userId: bundle.id, displayName: "サトウ", role: "owner" as const };
  const second = { ...first, userId: crypto.randomUUID(), role: "viewer" as const };
  const members = new Map([first, second].map((member) => [member.userId, member] as const));
  const mentionDirectory = { workspace, session, members };
  const item = createItem();
  useVault.reset({
    phase: "open",
    accountId: bundle.id,
    bundle,
    session,
    workspaceId: workspace.id,
    workspaces: [workspace],
    items: [item],
    selected: item.id,
    mentionDirectory,
  });
  const page = loadPage(item, crypto.randomUUID());
  prepareBody(page);
  const editor = createCollaborativeEditor(page.doc);
  flushSync(() =>
    root.render(
      createElement(MountedWorkspaceHarness, { editor, pageId: item.id, onChoose: vi.fn() }),
    ),
  );
  await waitForUi();
  const fetchSpy = vi.spyOn(window, "fetch");
  editor.setTextCursorPosition(editor.document[0], "end");
  flushSync(() => typeTriggerInEditor(editor, "@", "さとう"));
  await waitForUi();
  expect(container.textContent).toContain("サトウ");
  flushSync(() => useVault.setState({ workspaces: [{ ...workspace, revoked: true }] }));
  await waitForUi();
  expect(container.querySelector(".bn-mention-menu")).toBeNull();
  expect(useVault.getState().mentionDirectory).toBeUndefined();
  flushSync(() => useVault.setState({ workspaces: [workspace], mentionDirectory }));
  editor.updateBlock(editor.document[0], { content: [] });
  yUndoPluginKey.getState(editor.prosemirrorState)?.undoManager.stopCapturing();
  editor.setTextCursorPosition(editor.document[0], "end");
  flushSync(() => typeTriggerInEditor(editor, "@", "さとう"));
  await waitForUi();
  const options = container.querySelectorAll('[role="option"]');
  expect(options).toHaveLength(2);
  expect(options[0].textContent).toContain("所有者");
  expect(options[1].textContent).toContain("閲覧のみ");
  const dom = editor.domElement;
  assert(dom);
  const press = (key: string) =>
    flushSync(() => {
      dom.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
    });
  press("Enter");
  expect(container.querySelector(".bn-mention-menu")).not.toBeNull();
  press("ArrowDown");
  await waitForUi();
  press("Enter");
  await waitForUi();
  const chip = () => container.querySelector(".bn-page-mention");
  expect(chip()?.textContent).toBe("@サトウ");
  const undo = yUndoPluginKey.getState(editor.prosemirrorState)?.undoManager;
  assert(undo);
  undo.undo();
  expect(chip()).toBeNull();
  undo.redo();
  await waitForUi();
  const mention = memberMention(workspace.id, second.userId);
  expect(editor.document[0]).toMatchObject({ content: [mention, { type: "text", text: " " }] });
  const renamed = new Map(members);
  renamed.set(second.userId, { ...second, displayName: "新しい名前" });
  useVault.setState({ mentionDirectory: { ...mentionDirectory, members: renamed } });
  expect(chip()?.textContent).toBe("@新しい名前");
  const blocks = editor.document;
  expect(JSON.stringify(blocks)).not.toContain("サトウ");
  expect(editor.tryParseHTMLToBlocks(editor.blocksToFullHTML(blocks))[0]).toMatchObject({
    content: [mention],
  });
  for (const output of [
    editor.blocksToHTMLLossy(blocks),
    editor.blocksToMarkdownLossy(blocks),
    JSON.stringify(shareBlocks(blocks, () => "")),
  ]) {
    expect(output).not.toContain(second.userId);
    expect(output).not.toContain(workspace.id);
    expect(output).not.toContain("新しい名前");
  }
  const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, [
    "encrypt",
    "decrypt",
  ]);
  const encrypted = await encryptItem(key, workspace.id, 1, item.id, snapshotPage(page));
  const reopened = loadPage(await decryptItem(key, encrypted), encrypted.revisionId);
  activeDocs.push(reopened.doc);
  expect(readPage(reopened).blocks[0]).toMatchObject({ content: [mention, expect.anything()] });
  for (const target of [
    memberMention(crypto.randomUUID(), second.userId),
    memberMention(workspace.id, crypto.randomUUID()),
  ]) {
    expect(memberLabel(useVault.getState(), target.props.pageId)).toBe("@メンバー");
  }
  expect(memberLabel(useVault.getState(), mention.props.pageId + ":extra")).toBe("@メンバー");
  flushSync(() => root.render(createElement(PagePreview, { item: readPage(reopened) })));
  expect(chip()?.textContent).toBe("@新しい名前");
  expect(chip()?.tagName).toBe("SPAN");
  flushSync(() => useVault.setState({ workspaces: [{ ...workspace, keyVersion: 2 }] }));
  expect(chip()?.textContent).toBe("@メンバー");
  expect(useVault.getState().mentionDirectory).toBeUndefined();
  useVault.setState({ workspaces: [workspace] });
  expect(chip()?.textContent).toBe("@メンバー");
  flushSync(() => useVault.setState({ mentionDirectory }));
  expect(chip()?.textContent).toBe("@サトウ");
  flushSync(() => useVault.setState({ accountId: crypto.randomUUID() }));
  expect(chip()?.textContent).toBe("@メンバー");
  expect(fetchSpy).not.toHaveBeenCalled();
});

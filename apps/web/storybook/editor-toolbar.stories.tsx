import { ja } from "@blocknote/core/locales";
import { BlockNoteViewRaw, ComponentsContext, useCreateBlockNote } from "@blocknote/react";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { useEffect } from "react";
import { EDITOR_TABLE_OPTIONS } from "@/application/pages/table-utils";
import { editorSchema } from "@/ui/editor/checklist-accessibility.client";
import { editorComponents } from "@/ui/editor/editor-components.client";
import {
  EditorLinkToolbar,
  handleEditorLinkClick,
  ReadOnlyLinkToolbarController,
} from "@/ui/editor/editor-link-toolbar.client";
import { EditorFormattingToolbar } from "@/ui/editor/editor-toolbar.client";
import { MobileBlockActionsMenu } from "@/ui/editor/mobile-block-menu.client";
import blockStyles from "@/ui/editor/editor-blocks.module.css";
import mobileStyles from "@/ui/editor/editor-mobile.module.css";
import themeStyles from "@/ui/editor/editor-theme.module.css";
import styles from "@/ui/editor/editor.module.css";

const SURFACE_CLASS = `veylo-editor ${themeStyles.theme} ${styles.root} ${blockStyles.blocks}`;
const compactDockStoryStyle = { position: "static", marginTop: "var(--space-4)" } as const;
const noop = () => {};
const sampleRange = { from: 1, to: 6 };

const sampleLinkBlocks: (typeof editorSchema.PartialBlock)[] = [
  {
    type: "paragraph",
    content: [
      { type: "text", text: "装飾と色の確認用テキスト ", styles: {} },
      { type: "text", text: "強調テキスト", styles: { bold: true, backgroundColor: "yellow" } },
      { type: "text", text: " と ", styles: {} },
      {
        type: "link",
        href: "https://example.org/docs",
        content: [{ type: "text", text: "外部ドキュメント", styles: {} }],
      },
      { type: "text", text: "・", styles: {} },
      {
        type: "link",
        href: "#page=00000000-0000-4000-8000-000000000001",
        content: [{ type: "text", text: "内部ページリンク", styles: {} }],
      },
    ],
  },
  {
    type: "callout",
    props: { variant: "info" },
    content: "モバイルのブロック操作メニューから種類・色・複製・削除を操作できます。",
  },
];

function useStoryEditor(initialContent: (typeof editorSchema.PartialBlock)[]) {
  return useCreateBlockNote({
    schema: editorSchema,
    tables: EDITOR_TABLE_OPTIONS,
    dictionary: ja,
    initialContent,
    domAttributes: { editor: { "aria-label": "ページ本文" } },
    links: { onClick: handleEditorLinkClick },
  });
}

function DesktopFormattingStory({ dark }: { dark: boolean }) {
  const editor = useStoryEditor(sampleLinkBlocks);
  useEffect(() => {
    const first = editor.document.at(0);
    if (first) editor.setTextCursorPosition(first.id, "end");
  }, [editor]);

  return (
    <ComponentsContext.Provider value={editorComponents}>
      <BlockNoteViewRaw
        className={SURFACE_CLASS}
        editor={editor}
        editable
        theme={dark ? "dark" : "light"}
        sideMenu={false}
        formattingToolbar={false}
        slashMenu={false}
        linkToolbar={false}
        filePanel={false}
        tableHandles={false}
        emojiPicker={false}
      >
        <div className="story-stack" data-testid="story-desktop-toolbar">
          <EditorFormattingToolbar />
        </div>
      </BlockNoteViewRaw>
    </ComponentsContext.Provider>
  );
}

function CompactDockStory({ dark }: { dark: boolean }) {
  const editor = useStoryEditor(sampleLinkBlocks);
  useEffect(() => {
    const target = editor.document.at(1) ?? editor.document.at(0);
    if (target) editor.setTextCursorPosition(target.id, "end");
  }, [editor]);

  return (
    <ComponentsContext.Provider value={editorComponents}>
      <BlockNoteViewRaw
        className={SURFACE_CLASS}
        editor={editor}
        editable
        theme={dark ? "dark" : "light"}
        sideMenu={false}
        formattingToolbar={false}
        slashMenu={false}
        linkToolbar={false}
        filePanel={false}
        tableHandles={false}
        emojiPicker={false}
      >
        <section
          className={mobileStyles.compactDock}
          data-testid="story-compact-dock"
          aria-label="モバイル編集ツールバー"
          style={compactDockStoryStyle}
        >
          <div className="bn-toolbar bn-formatting-toolbar" role="toolbar">
            <MobileBlockActionsMenu showFormatting />
          </div>
        </section>
      </BlockNoteViewRaw>
    </ComponentsContext.Provider>
  );
}

function LinkToolbarStatesStory({ dark }: { dark: boolean }) {
  const editor = useStoryEditor(sampleLinkBlocks);
  return (
    <ComponentsContext.Provider value={editorComponents}>
      <BlockNoteViewRaw
        className={SURFACE_CLASS}
        editor={editor}
        editable
        theme={dark ? "dark" : "light"}
        sideMenu={false}
        formattingToolbar={false}
        slashMenu={false}
        linkToolbar={false}
        filePanel={false}
        tableHandles={false}
        emojiPicker={false}
      >
        <div className="story-stack" data-testid="story-link-toolbars">
          <div data-testid="link-toolbar-external">
            <EditorLinkToolbar
              url="https://example.org/docs"
              text="外部ドキュメント"
              range={sampleRange}
              setToolbarOpen={noop}
              setToolbarPositionFrozen={noop}
            />
          </div>
          <div data-testid="link-toolbar-internal">
            <EditorLinkToolbar
              url="#page=00000000-0000-4000-8000-000000000001"
              text="内部ページリンク"
              range={sampleRange}
              setToolbarOpen={noop}
              setToolbarPositionFrozen={noop}
            />
          </div>
          <div data-testid="link-toolbar-unsafe">
            <EditorLinkToolbar
              url="javascript:alert(1)"
              text="危険リンク"
              range={sampleRange}
              setToolbarOpen={noop}
              setToolbarPositionFrozen={noop}
            />
          </div>
        </div>
      </BlockNoteViewRaw>
    </ComponentsContext.Provider>
  );
}

function ReadOnlyLinkViewerStory({ dark }: { dark: boolean }) {
  const editor = useStoryEditor(sampleLinkBlocks);
  return (
    <ComponentsContext.Provider value={editorComponents}>
      <BlockNoteViewRaw
        className={SURFACE_CLASS}
        editor={editor}
        editable={false}
        theme={dark ? "dark" : "light"}
        sideMenu={false}
        formattingToolbar={false}
        slashMenu={false}
        linkToolbar={false}
        filePanel={false}
        tableHandles={false}
        emojiPicker={false}
      >
        <ReadOnlyLinkToolbarController />
      </BlockNoteViewRaw>
    </ComponentsContext.Provider>
  );
}

function ToolbarStoryCanvas({
  mode,
  dark = false,
}: {
  mode: "desktop" | "compact" | "links" | "readonly-links";
  dark?: boolean;
}) {
  if (mode === "compact") return <CompactDockStory dark={dark} />;
  if (mode === "links") return <LinkToolbarStatesStory dark={dark} />;
  if (mode === "readonly-links") return <ReadOnlyLinkViewerStory dark={dark} />;
  return <DesktopFormattingStory dark={dark} />;
}

const meta = {
  title: "Editor/Toolbar",
  component: ToolbarStoryCanvas,
  tags: ["autodocs"],
  parameters: {
    docs: {
      description: {
        component:
          "デスクトップ書式ツールバー・色ピッカー・モバイルブロック操作メニュー・リンクツールバー（編集・閲覧専用・危険URL無効化）を架空データで確認する。",
      },
    },
  },
  render: (args, context) => (
    <ToolbarStoryCanvas mode={args.mode} dark={context.globals.theme === "dark"} />
  ),
} satisfies Meta<typeof ToolbarStoryCanvas>;

export default meta;
type Story = StoryObj<typeof meta>;

export const DesktopFormatting: Story = {
  args: { mode: "desktop" },
};

export const CompactMobileMenu: Story = {
  args: { mode: "compact" },
};

export const LinkToolbarStates: Story = {
  args: { mode: "links" },
};

export const ReadOnlyLinkViewer: Story = {
  args: { mode: "readonly-links" },
};

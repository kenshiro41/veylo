import { ja } from "@blocknote/core/locales";
import { useCreateBlockNote } from "@blocknote/react";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { EDITOR_TABLE_OPTIONS } from "@/application/pages/table-utils";
import { editorSchema } from "@/ui/editor/checklist-accessibility.client";
import { codeHighlightExtension } from "@/ui/editor/code-highlight-plugin.client";
import { handleEditorLinkClick } from "@/ui/editor/editor-link-toolbar.client";
import { tableEnhancementsExtension } from "@/ui/editor/editor-table-extension.client";
import { EditorView } from "@/ui/editor/editor.client";

const richBlocks: (typeof editorSchema.PartialBlock)[] = [
  { type: "heading", props: { level: 1 }, content: "エディタ・ブロックと表の確認" },
  {
    type: "callout",
    props: { variant: "tip" },
    content: "コールアウト・チェックリスト・コード・数式・表のレイアウトとテーマを確認します。",
  },
  {
    type: "checkListItem",
    props: { checked: false },
    content: "狭幅端末でもチェックボックスと本文が崩れず操作できること",
  },
  { type: "checkListItem", props: { checked: true }, content: "完了済みのタスク項目" },
  {
    type: "codeBlock",
    props: { language: "typescript" },
    content: 'const greeting = "hello veylo";\nconsole.log(greeting);',
  },
  { type: "math", props: { latex: "E = mc^2" } },
  { type: "divider" },
  { type: "paragraph", content: "最後の段落テキスト" },
];

const canvasStyle = { maxWidth: 760, paddingBottom: 80 } as const;

const tableBlocks: (typeof editorSchema.PartialBlock)[] = [
  { type: "heading", props: { level: 2 }, content: "表編集の確認" },
  {
    type: "table",
    content: {
      type: "tableContent",
      headerRows: 1,
      rows: [
        {
          cells: ["項目", "状態", "担当", "備考"],
        },
        {
          cells: [
            {
              type: "tableCell",
              props: { backgroundColor: "blue" },
              content: [{ type: "text", text: "Storybook カタログ", styles: { bold: true } }],
            },
            {
              type: "tableCell",
              props: { backgroundColor: "green" },
              content: "完了",
            },
            { type: "tableCell", content: "UI" },
            { type: "tableCell", content: "テーマ・狭幅・a11y 検証" },
          ],
        },
        {
          cells: [
            {
              type: "tableCell",
              props: { colspan: 2 },
              content: "結合セルの折り返し確認",
            },
            { type: "tableCell", content: "QA" },
            { type: "tableCell", content: "PC ハンドル / モバイル表メニュー" },
          ],
        },
      ],
    },
  },
];

function BlockAndTableCanvas({
  variant,
  readOnly = false,
  dark = false,
}: {
  variant: "blocks" | "table";
  readOnly?: boolean;
  dark?: boolean;
}) {
  const editor = useCreateBlockNote({
    schema: editorSchema,
    tables: EDITOR_TABLE_OPTIONS,
    dictionary: ja,
    initialContent: variant === "table" ? tableBlocks : richBlocks,
    extensions: [codeHighlightExtension, tableEnhancementsExtension],
    domAttributes: { editor: { "aria-label": "ページ本文" } },
    links: { onClick: handleEditorLinkClick },
  });

  return (
    <div style={canvasStyle}>
      <EditorView editor={editor} dark={dark} readOnly={readOnly} />
    </div>
  );
}

const meta = {
  title: "Editor/BlockAndTable",
  component: BlockAndTableCanvas,
  tags: ["autodocs"],
  parameters: {
    docs: {
      description: {
        component:
          "標準ブロック・コールアウト・コード・数式・表および閲覧専用（Viewer）モードを架空データで確認する。",
      },
    },
  },
  render: (args, context) => (
    <BlockAndTableCanvas
      variant={args.variant}
      readOnly={args.readOnly}
      dark={context.globals.theme === "dark"}
    />
  ),
} satisfies Meta<typeof BlockAndTableCanvas>;

export default meta;
type Story = StoryObj<typeof meta>;

export const RichBlocksEditable: Story = {
  args: { variant: "blocks", readOnly: false },
};

export const ViewerReadOnly: Story = {
  args: { variant: "blocks", readOnly: true },
};

export const TableEditable: Story = {
  args: { variant: "table", readOnly: false },
};

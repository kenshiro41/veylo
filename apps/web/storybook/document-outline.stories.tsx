import type { Meta, StoryObj } from "@storybook/react-vite";
import { type ComponentProps, useState } from "react";
import { fn } from "storybook/test";
import type { OutlineHeadingEntry } from "@/ui/editor/document-outline";
import { DocumentOutlinePanel } from "@/ui/editor/document-outline.client";

const sampleHeadings: OutlineHeadingEntry[] = [
  { id: "h-1", level: 1, text: "アーキテクチャ概要", depth: 0, duplicateIndex: 0 },
  { id: "h-2", level: 2, text: "暗号化と鍵管理", depth: 1, duplicateIndex: 0 },
  { id: "h-3", level: 3, text: "ローカル保管庫の初期化", depth: 2, duplicateIndex: 0 },
  { id: "h-4", level: 3, text: "端末間同期と競合解決", depth: 2, duplicateIndex: 0 },
  { id: "h-5", level: 2, text: "検証と運用チェック", depth: 1, duplicateIndex: 0 },
];

const longJapaneseHeadings: OutlineHeadingEntry[] = [
  {
    id: "lh-1",
    level: 1,
    text: "長い日本語の見出しがサイドアウトラインの幅に収まり横溢れせず最大2行で読みやすく表示されることの確認",
    depth: 0,
    duplicateIndex: 0,
  },
  {
    id: "lh-2",
    level: 2,
    text: "暗号化済みオフラインデータの同期状態遷移と再接続時の復旧手順まとめ",
    depth: 1,
    duplicateIndex: 0,
  },
  {
    id: "lh-3",
    level: 3,
    text: "同じ名前の見出し",
    depth: 2,
    duplicateIndex: 0,
  },
  {
    id: "lh-4",
    level: 3,
    text: "同じ名前の見出し",
    depth: 2,
    duplicateIndex: 1,
  },
];

const storyFrameStyle = {
  minHeight: 280,
  padding: 16,
  display: "flex",
  justifyContent: "flex-end",
} as const;

type StoryArgs = ComponentProps<typeof DocumentOutlinePanel>;

function useOutlineStory(args: StoryArgs) {
  const [activeId, setActiveId] = useState<string | null>(args.activeId);
  const handleSelect = (headingId: string) => {
    setActiveId(headingId);
    args.onSelect(headingId);
  };
  return { activeId, handleSelect };
}

function Render(args: StoryArgs) {
  const { activeId, handleSelect } = useOutlineStory(args);
  return (
    <div style={storyFrameStyle}>
      <DocumentOutlinePanel
        headings={args.headings}
        activeId={activeId}
        floating={args.floating}
        onSelect={handleSelect}
        onClose={args.onClose}
      />
    </div>
  );
}

const meta = {
  title: "Editor/DocumentOutline",
  component: DocumentOutlinePanel,
  tags: ["autodocs"],
  args: {
    headings: sampleHeadings,
    activeId: "h-2",
    floating: false,
    onSelect: fn(),
    onClose: fn(),
  },
  render: Render,
  parameters: {
    docs: {
      description: {
        component:
          "現在開いているページの見出し（H1〜H3）をリアルタイム抽出し、クリックで該当見出しへスムーズスクロール・現在位置ハイライトを行う開閉式アウトラインパネル。",
      },
    },
  },
} satisfies Meta<typeof DocumentOutlinePanel>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const LongJapanese: Story = {
  args: { headings: longJapaneseHeadings, activeId: "lh-2" },
};
export const Empty: Story = {
  args: { headings: [], activeId: null },
};
export const Floating: Story = {
  args: { headings: sampleHeadings, activeId: "h-3", floating: true },
};

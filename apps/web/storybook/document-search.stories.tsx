import type { Meta, StoryObj } from "@storybook/react-vite";
import { type ComponentProps, useState } from "react";
import { fn } from "storybook/test";
import { DocumentSearchBar } from "@/ui/editor/document-search.client";

const storyFrameStyle = { minHeight: 120, paddingTop: 16 } as const;

type StoryArgs = ComponentProps<typeof DocumentSearchBar>;

function useSearchBarStory(args: StoryArgs) {
  const [query, setQuery] = useState(args.query);
  const [activeIndex, setActiveIndex] = useState(args.activeIndex);
  const total = query.length === 0 ? 0 : query.includes("該当なし") ? 0 : Math.max(args.total, 0);
  const onQueryChange = (value: string) => {
    setQuery(value);
    setActiveIndex(0);
    args.onQueryChange(value);
  };
  const onNext = () => {
    if (total > 0) setActiveIndex((current) => (current + 1) % total);
    args.onNext();
  };
  const onPrev = () => {
    if (total > 0) setActiveIndex((current) => (current - 1 + total) % total);
    args.onPrev();
  };
  return { query, activeIndex, total, onQueryChange, onNext, onPrev };
}

function Render(args: StoryArgs) {
  const { query, activeIndex, total, onQueryChange, onNext, onPrev } = useSearchBarStory(args);
  return (
    <div style={storyFrameStyle}>
      <DocumentSearchBar
        query={query}
        activeIndex={activeIndex}
        total={total}
        onQueryChange={onQueryChange}
        onNext={onNext}
        onPrev={onPrev}
        onClose={args.onClose}
        canReplace={args.canReplace}
        replaceOpen={args.replaceOpen}
        replacement={args.replacement}
        canReplaceCurrent={args.canReplaceCurrent}
        canReplaceAll={args.canReplaceAll}
        onToggleReplace={args.onToggleReplace}
        onReplacementChange={args.onReplacementChange}
        onReplaceCurrent={args.onReplaceCurrent}
        onReplaceAll={args.onReplaceAll}
      />
    </div>
  );
}

const meta = {
  title: "Editor/DocumentSearchBar",
  component: DocumentSearchBar,
  tags: ["autodocs"],
  args: {
    query: "暗号化",
    activeIndex: 0,
    total: 4,
    onQueryChange: fn(),
    onNext: fn(),
    onPrev: fn(),
    onClose: fn(),
  },
  render: Render,
  parameters: {
    docs: {
      description: {
        component:
          "現在開いているページ専用の検索バー。Enter / Shift+Enter と前後ボタンで一致箇所を移動し、Escape で終了する。",
      },
    },
  },
} satisfies Meta<typeof DocumentSearchBar>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const Empty: Story = { args: { query: "", activeIndex: 0, total: 0 } };
export const NoMatches: Story = { args: { query: "該当なし", activeIndex: 0, total: 0 } };
export const WithReplace: Story = {
  args: {
    canReplace: true,
    replaceOpen: true,
    replacement: "復号",
    canReplaceCurrent: true,
    canReplaceAll: true,
    onToggleReplace: fn(),
    onReplacementChange: fn(),
    onReplaceCurrent: fn(),
    onReplaceAll: fn(),
  },
};

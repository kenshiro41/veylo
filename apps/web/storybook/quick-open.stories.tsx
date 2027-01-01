import type { Meta, StoryObj } from "@storybook/react-vite";
import { type ComponentProps, useRef, useState } from "react";
import { fn } from "storybook/test";
import { matchesPageSearch } from "@/application/pages/page-search.client";
import { buildQuickOpenCommands, type QuickOpenCommandId } from "@/ui/pages/quick-open-commands";
import { QuickOpenDialog } from "@/ui/pages/quick-open-dialog.client";
import { Button } from "@/ui/primitives/button.client";
import { type Item } from "@veylo/core";

function samplePage(overrides: Partial<Item> & Pick<Item, "id" | "title">): Item {
  return {
    kind: "notes",
    icon: "📄",
    tags: [],
    favorite: false,
    locked: false,
    parentId: null,
    order: 0,
    blocks: [],
    ...overrides,
  };
}

const defaultItems: Item[] = [
  samplePage({
    id: "page-root",
    title: "製品ロードマップ",
    icon: "📚",
    favorite: true,
    tags: ["計画"],
    order: 1,
    blocks: [{ type: "paragraph", content: "第4四半期の設計方針" }],
  }),
  samplePage({
    id: "page-child",
    title: "キーボード移動の仕様",
    icon: "💡",
    parentId: "page-root",
    tags: ["ux", "search"],
    order: 1,
    blocks: [{ type: "paragraph", content: "クイックページ移動の操作手順" }],
  }),
  samplePage({
    id: "page-recent",
    title: "定例ミーティングメモ",
    icon: "🌿",
    order: 2,
    blocks: [{ type: "paragraph", content: "今週の議論まとめ" }],
  }),
  samplePage({
    id: "page-other",
    title: "設計メモ",
    icon: "📄",
    order: 3,
    blocks: [{ type: "paragraph", content: "ローカルファースト設計" }],
  }),
];

const longJapaneseItems: Item[] = [
  samplePage({
    id: "long-parent",
    title: "長い親階層タイトルが狭幅のモバイル画面でも折り返して識別できる確認用ページ",
    icon: "📚",
    order: 1,
  }),
  samplePage({
    id: "long-child",
    title:
      "長い日本語のページタイトルがダイアログ一覧や選択状態で途切れずに折り返して読めることの確認用サンプル",
    icon: "💡",
    parentId: "long-parent",
    favorite: true,
    order: 1,
  }),
];

const manyQuickOpenItems: Item[] = Array.from({ length: 18 }, (_, index) =>
  samplePage({
    id: `many-page-${index + 1}`,
    title: `モバイル検索確認メモ ${index + 1} — キーボード表示中でも一覧と下部件数案内が画面内に収まる`,
    icon: index % 2 === 0 ? "📄" : "💡",
    favorite: index === 0,
    order: index + 1,
  }),
);

const defaultCommands = buildQuickOpenCommands({
  readOnly: false,
  sharedWorkspace: false,
  dark: false,
  selectedItem: defaultItems[0],
  selectedUncached: false,
  canShareLink: true,
});

const readOnlyCommands = buildQuickOpenCommands({
  readOnly: true,
  sharedWorkspace: true,
  dark: false,
  selectedItem: defaultItems[0],
  selectedUncached: false,
  canShareLink: false,
});

function useQuickOpenStory(args: ComponentProps<typeof QuickOpenDialog>) {
  const [open, setOpen] = useState(false);
  const [selectedId, setSelectedId] = useState(args.selectedId ?? null);
  const [lastCommand, setLastCommand] = useState<string>("なし");
  const triggerRef = useRef<HTMLButtonElement>(null);

  const show = () => setOpen(true);
  const close = () => {
    setOpen(false);
    args.close();
  };
  const onSelect = (id: string) => {
    setSelectedId(id);
    args.onSelect(id);
    setOpen(false);
  };
  const onExecuteCommand = (id: QuickOpenCommandId) => {
    const label = args.commands?.find((command) => command.id === id)?.label ?? id;
    setLastCommand(label);
    args.onExecuteCommand?.(id);
    setOpen(false);
  };
  return { open, selectedId, lastCommand, triggerRef, show, close, onSelect, onExecuteCommand };
}

function QuickOpenExample(args: ComponentProps<typeof QuickOpenDialog>) {
  const { open, selectedId, lastCommand, triggerRef, show, close, onSelect, onExecuteCommand } =
    useQuickOpenStory(args);
  const currentTitle = args.items.find((item) => item.id === selectedId)?.title ?? "未選択";

  return (
    <div className="story-stack">
      <p>現在のページ: {currentTitle}</p>
      <p>最後に実行したコマンド: {lastCommand}</p>
      <Button ref={triggerRef} label="ページへ移動を開く" onClick={show} />
      {open && (
        <QuickOpenDialog
          {...args}
          selectedId={selectedId}
          onSelect={onSelect}
          onExecuteCommand={onExecuteCommand}
          close={close}
          finalFocus={triggerRef}
        />
      )}
    </div>
  );
}

const meta = {
  title: "Pages/QuickOpenDialog",
  component: QuickOpenDialog,
  tags: ["autodocs"],
  args: {
    items: defaultItems,
    uncachedIds: new Set<string>(),
    selectedId: "page-root",
    recentIds: ["page-recent", "page-root"],
    commands: defaultCommands,
    updatedAt: () => new Date(2026, 3, 1).getTime(),
    matchesSearch: matchesPageSearch,
    onSelect: fn(),
    onExecuteCommand: fn(),
    close: fn(),
  },
  render: QuickOpenExample,
  parameters: {
    docs: {
      description: {
        component:
          "キーボード中心のクイックページ移動・コマンドパレット。更新日・タグ・添付・お気に入り・ロックの絞り込み、最近開いたページ・お気に入り・階層パス・`>` コマンド実行・権限によるコマンド制御・IME 制御を確認する。",
      },
    },
  },
} satisfies Meta<typeof QuickOpenDialog>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const UncachedBodies: Story = {
  args: {
    uncachedIds: new Set(["page-recent", "page-other"]),
  },
};
export const LongJapanese: Story = {
  args: {
    items: longJapaneseItems,
    selectedId: "long-child",
    recentIds: [],
  },
};
export const Empty: Story = {
  args: {
    items: [],
    selectedId: null,
    recentIds: [],
  },
};
export const CompactScrollableList: Story = {
  args: {
    items: manyQuickOpenItems,
    uncachedIds: new Set(["many-page-3", "many-page-4"]),
    selectedId: "many-page-1",
    recentIds: ["many-page-2", "many-page-1"],
  },
};
export const ReadOnlyCommands: Story = {
  args: {
    commands: readOnlyCommands,
  },
};

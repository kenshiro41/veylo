import type { Meta, StoryObj } from "@storybook/react-vite";
import { useState } from "react";
import { EditorSlashMenuView, type SlashMenuItemView } from "@/ui/editor/editor-slash-menu.client";
import styles from "@/ui/editor/editor-theme.module.css";

const sampleItems: SlashMenuItemView[] = [
  { key: "paragraph", title: "標準テキスト", group: "基本", iconName: "text", badge: "Ctrl+Alt+0" },
  { key: "heading", title: "見出し 1", group: "基本", iconName: "heading1", badge: "Ctrl+Alt+1" },
  {
    key: "check_list",
    title: "チェックリスト",
    group: "基本",
    iconName: "checkList",
    badge: "Ctrl+Shift+9",
  },
  { key: "image", title: "画像", group: "メディア", iconName: "image" },
  { key: "file", title: "ファイル", group: "メディア", iconName: "file" },
  { key: "table", title: "表", group: "高度なブロック", iconName: "table" },
  {
    key: "code_block",
    title: "コードブロック",
    group: "高度なブロック",
    iconName: "code",
    badge: "Ctrl+Alt+C",
  },
];

const longLabelItems: SlashMenuItemView[] = [
  {
    key: "long-basic",
    title: "とても長い日本語のブロック項目名でも横溢れせずに折り返して表示する標準ブロック",
    group: "基本",
    iconName: "text",
    badge: "Ctrl+Alt+0",
  },
  {
    key: "long-media",
    title: "大容量の暗号化済み添付ファイルとメディア埋め込み用ブロック",
    group: "メディア",
    iconName: "file",
  },
];

function useSlashMenuStoryModel(items: readonly SlashMenuItemView[]) {
  const [selectedIndex, setSelectedIndex] = useState(0);
  const handleSelect = (item: SlashMenuItemView) => {
    const index = items.findIndex((entry) => entry.key === item.key);
    if (index >= 0) setSelectedIndex(index);
  };
  return { selectedIndex, handleSelect };
}

function SlashMenuStoryCanvas({
  items,
  loadingState = "loaded",
}: {
  items: readonly SlashMenuItemView[];
  loadingState?: "loading-initial" | "loading" | "loaded";
}) {
  const { selectedIndex, handleSelect } = useSlashMenuStoryModel(items);

  return (
    <div className={`veylo-editor bn-root ${styles.theme}`}>
      <EditorSlashMenuView
        items={items}
        selectedIndex={items.length ? selectedIndex : undefined}
        loadingState={loadingState}
        onSelect={handleSelect}
      />
    </div>
  );
}

const meta = {
  title: "Editor/SlashMenu",
  component: SlashMenuStoryCanvas,
  tags: ["autodocs"],
  parameters: {
    docs: {
      description: {
        component:
          "エディタの `/` 挿入メニューとモバイル `+` メニューで共有するブロック一覧。架空データのみで描画する。",
      },
    },
  },
  decorators: [
    (Story, context) => (
      <div
        className={`veylo-editor bn-root ${styles.theme}`}
        data-color-scheme={context.globals.theme === "dark" ? "dark" : "light"}
      >
        <Story />
      </div>
    ),
  ],
} satisfies Meta<typeof SlashMenuStoryCanvas>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {
  args: { items: sampleItems },
};

export const LongLabels: Story = {
  args: { items: longLabelItems },
};

export const Empty: Story = {
  args: { items: [] },
};

export const Loading: Story = {
  args: { items: [], loadingState: "loading-initial" },
};

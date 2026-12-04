import type { Meta, StoryObj } from "@storybook/react-vite";
import type { ComponentProps } from "react";
import { useArgs } from "storybook/preview-api";
import { fn } from "storybook/test";
import { SearchSelect } from "@/ui/primitives/select.client";

function useSearchSelectExample(args: ComponentProps<typeof SearchSelect>) {
  const [, updateArgs] = useArgs<ComponentProps<typeof SearchSelect>>();
  const onChange = (value: string) => {
    updateArgs({ value });
    args.onChange(value);
  };
  return onChange;
}

function Render(args: ComponentProps<typeof SearchSelect>) {
  const onChange = useSearchSelectExample(args);
  return <SearchSelect {...args} onChange={onChange} />;
}

const meta = {
  title: "Primitives/SearchSelect",
  component: SearchSelect,
  tags: ["autodocs"],
  args: {
    className: "story-stack",
    label: "表示順",
    searchLabel: "表示順を検索",
    options: [
      { value: "title", label: "タイトル順" },
      { value: "updated", label: "更新順" },
    ],
    value: "title",
    onChange: fn(),
  },
  render: Render,
  parameters: {
    docs: {
      description: {
        component:
          "検索で絞り込み、単一の選択肢を選ぶ。矢印キーと Enter で操作する。該当なしは status で通知する。",
      },
    },
  },
} satisfies Meta<typeof SearchSelect>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const LongOptions: Story = {
  args: {
    options: [
      { value: "short", label: "短い選択肢" },
      {
        value: "long-1",
        label: "長い日本語の選択肢が狭いトリガーでも省略されず折り返して判別できる表示例・甲",
      },
      {
        value: "long-2",
        label: "長い日本語の選択肢が狭いトリガーでも省略されず折り返して判別できる表示例・乙",
      },
    ],
    value: "long-1",
  },
};
export const Empty: Story = { args: { options: [], value: "" } };
export const Disabled: Story = { args: { disabled: true } };
export const GhostWithFooter: Story = {
  args: {
    triggerVariant: "ghost",
    triggerText: "タグ",
    triggerLeading: (
      <span
        aria-hidden="true"
        style={{
          width: 20,
          height: 20,
          display: "grid",
          placeItems: "center",
          borderRadius: 4,
          background: "var(--wash)",
          color: "var(--accent)",
          fontSize: "0.75rem",
          fontWeight: 600,
          flexShrink: 0,
        }}
      >
        #
      </span>
    ),
    triggerTrailing: (
      <small aria-hidden="true" style={{ color: "var(--faint)", fontSize: "0.75rem" }}>
        2
      </small>
    ),
    footer: (
      <div
        style={{
          borderTop: "1px solid var(--line)",
          padding: "6px 8px",
          color: "var(--faint)",
          fontSize: "0.75rem",
        }}
      >
        個人 · 自分専用
      </div>
    ),
  },
};

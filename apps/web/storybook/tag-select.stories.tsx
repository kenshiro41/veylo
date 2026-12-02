import type { Meta, StoryObj } from "@storybook/react-vite";
import type { ComponentProps } from "react";
import { useArgs } from "storybook/preview-api";
import { fn } from "storybook/test";
import { mergeTags } from "@/ui/editor/page-tags";
import { TagSelect } from "@/ui/primitives/select.client";

function useTagSelectExample(args: ComponentProps<typeof TagSelect>) {
  const [, updateArgs] = useArgs<ComponentProps<typeof TagSelect>>();
  const onChange = (value: string[]) => {
    updateArgs({ value });
    args.onChange(value);
  };
  const onCreate = (query: string) => {
    const value = mergeTags(args.value, query);
    const options = Array.from(new Set([...args.options, ...value])).toSorted();
    updateArgs({ value, options });
    args.onCreate(query);
    args.onChange(value);
  };
  return { onChange, onCreate };
}

function Render(args: ComponentProps<typeof TagSelect>) {
  const { onChange, onCreate } = useTagSelectExample(args);
  return <TagSelect {...args} onChange={onChange} onCreate={onCreate} />;
}

const meta = {
  title: "Primitives/TagSelect",
  component: TagSelect,
  tags: ["autodocs"],
  args: {
    className: "story-stack",
    label: "タグ",
    searchLabel: "タグを検索",
    placeholder: "検索・新規追加（カンマ区切り可）",
    options: ["仕事", "個人", "学習"].toSorted(),
    value: ["仕事"],
    onChange: fn(),
    onCreate: fn(),
  },
  render: Render,
  parameters: {
    docs: {
      description: {
        component:
          "複数タグの選択とカンマ区切りの追加。追加可能な入力は該当なしとして通知しない。変更は Story の args にのみ保存する。",
      },
    },
  },
} satisfies Meta<typeof TagSelect>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const LongOptions: Story = {
  args: {
    options: [
      "仕事",
      "長い日本語のタグ名でも折り返して全文を確認できる検証用ラベル・設計見直し",
      "長い日本語のタグ名でも折り返して全文を確認できる検証用ラベル・実装確認",
    ],
    value: ["長い日本語のタグ名でも折り返して全文を確認できる検証用ラベル・設計見直し"],
  },
};
export const Empty: Story = { args: { options: [], value: [] } };
export const Disabled: Story = { args: { disabled: true } };

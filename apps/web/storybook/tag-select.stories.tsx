import type { Meta, StoryObj } from "@storybook/react-vite";
import { useState, type ComponentProps } from "react";
import { fn } from "storybook/test";
import { TagSelect } from "@/ui/primitives/select.client";

function useTagSelectExample(args: ComponentProps<typeof TagSelect>) {
  const [value, setValue] = useState(args.value);
  const [created, setCreated] = useState<string[]>([]);
  const options = [...args.options, ...created];
  const onChange = (next: string[]) => {
    setValue(next);
    args.onChange(next);
  };
  const onCreate = (query: string) => {
    const tag = query.trim();
    if (!tag || options.includes(tag)) return;
    setCreated((previous) => [...previous, tag]);
    onChange([...value, tag]);
    args.onCreate(query);
  };
  return { options, value, onChange, onCreate };
}

function TagSelectExample(args: ComponentProps<typeof TagSelect>) {
  const { options, value, onChange, onCreate } = useTagSelectExample(args);
  return (
    <TagSelect {...args} options={options} value={value} onChange={onChange} onCreate={onCreate} />
  );
}

const meta = {
  title: "Primitives/TagSelect",
  component: TagSelect,
  tags: ["autodocs"],
  args: {
    className: "story-stack",
    label: "タグ",
    searchLabel: "タグを検索",
    options: ["仕事", "個人", "学習"],
    value: ["仕事"],
    onChange: fn(),
    onCreate: fn(),
  },
  render: (args) => <TagSelectExample key={JSON.stringify(args.value)} {...args} />,
  parameters: {
    docs: {
      description: {
        component: "複数タグの選択と追加。Story の変更はローカル状態にのみ保存する。",
      },
    },
  },
} satisfies Meta<typeof TagSelect>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const Empty: Story = { args: { options: [], value: [] } };
export const Disabled: Story = { args: { disabled: true } };

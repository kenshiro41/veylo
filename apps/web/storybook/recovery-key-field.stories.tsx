import type { Meta, StoryObj } from "@storybook/react-vite";
import { type ChangeEvent, type ComponentProps, useState } from "react";
import { fn } from "storybook/test";
import { RecoveryKeyField } from "@/ui/recovery-key-field.client";

function useRecoveryKeyExample(args: ComponentProps<typeof RecoveryKeyField>) {
  const [value, setValue] = useState(args.value);
  const change = (event: ChangeEvent<HTMLInputElement>) => {
    setValue(event.target.value);
    args.onChange(event);
  };
  return { value, change };
}

function Render(args: ComponentProps<typeof RecoveryKeyField>) {
  const { value, change } = useRecoveryKeyExample(args);
  return <RecoveryKeyField {...args} value={value} onChange={change} />;
}

const meta = {
  title: "Forms/RecoveryKeyField",
  component: RecoveryKeyField,
  tags: ["autodocs"],
  args: { value: "", required: true, onChange: fn() },
  render: Render,
  parameters: {
    docs: {
      description: {
        component:
          "復旧キー専用入力。秘密値の所有・破棄と必須条件は呼び出し元のフォームが担当する。",
      },
    },
  },
} satisfies Meta<typeof RecoveryKeyField>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const Optional: Story = { args: { required: false, label: "復旧キー（任意）" } };
export const Disabled: Story = { args: { disabled: true } };

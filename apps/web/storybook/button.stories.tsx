import type { Meta, StoryObj } from "@storybook/react-vite";
import { fn } from "storybook/test";
import { Button } from "@/ui/primitives/button.client";
import { Icon } from "@/ui/primitives/icon";

const meta = {
  title: "Primitives/Button",
  component: Button,
  tags: ["autodocs"],
  args: { label: "保存", onClick: fn() },
  parameters: {
    docs: {
      description: {
        component: "通常の操作ボタン。Tab でフォーカスし、Enter / Space で操作する。",
      },
    },
  },
} satisfies Meta<typeof Button>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const Primary: Story = { args: { variant: "primary" } };
export const Destructive: Story = { args: { variant: "destructive", label: "削除" } };
export const Small: Story = { args: { size: "sm" } };
export const FullWidth: Story = { args: { width: "100%", variant: "primary" } };
export const WithIcon: Story = { args: { icon: <Icon name="check" /> } };
export const Disabled: Story = { args: { disabled: true } };
export const Busy: Story = { args: { busy: true, label: "保存中" } };

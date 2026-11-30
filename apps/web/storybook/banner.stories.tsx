import type { Meta, StoryObj } from "@storybook/react-vite";
import { Banner } from "@/ui/primitives/banner.client";
import { Button } from "@/ui/primitives/button.client";
import { Icon } from "@/ui/primitives/icon";

const meta = {
  title: "Primitives/Banner",
  component: Banner,
  tags: ["autodocs"],
  args: { title: "端末間同期", children: <p>この端末は承認済みです。</p> },
} satisfies Meta<typeof Banner>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const WithIcon: Story = { args: { icon: <Icon name="cloud" size={24} /> } };
export const WithAction: Story = { args: { action: <Button label="確認する" size="sm" /> } };

import type { Meta, StoryObj } from "@storybook/react-vite";
import { Notice } from "@/ui/primitives/notice.client";

const meta = {
  title: "Primitives/Notice",
  component: Notice,
  tags: ["autodocs"],
  args: { children: "接続状態を確認してください。" },
} satisfies Meta<typeof Notice>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const Error: Story = { args: { variant: "error", children: "処理に失敗しました。" } };
export const Success: Story = { args: { variant: "success", children: "保存しました。" } };
export const Block: Story = { args: { block: true, children: <p>設定を確認してください。</p> } };

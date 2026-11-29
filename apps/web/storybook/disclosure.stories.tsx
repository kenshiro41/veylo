import type { Meta, StoryObj } from "@storybook/react-vite";
import { Disclosure } from "@/ui/primitives/disclosure.client";

const meta = {
  title: "Primitives/Disclosure",
  component: Disclosure,
  tags: ["autodocs"],
  args: { summary: "詳細設定", children: <p>詳細情報の例</p> },
} satisfies Meta<typeof Disclosure>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};

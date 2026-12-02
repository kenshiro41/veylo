import type { Meta, StoryObj } from "@storybook/react-vite";
import { IconTooltip } from "@/ui/primitives/tooltip.client";

const meta = {
  title: "Primitives/IconTooltip",
  component: IconTooltip,
  tags: ["autodocs"],
  args: { name: "alert", label: "補足情報" },
  parameters: {
    docs: {
      description: { component: "hover、キーボードフォーカス、クリックで補足情報を表示する。" },
    },
  },
} satisfies Meta<typeof IconTooltip>;

export default meta;
type Story = StoryObj<typeof meta>;
export const Default: Story = {};
export const Row: Story = { args: { size: "row" } };
export const Small: Story = { args: { size: "sm" } };

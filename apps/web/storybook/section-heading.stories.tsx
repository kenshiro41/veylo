import type { Meta, StoryObj } from "@storybook/react-vite";
import { SectionHeading } from "@/ui/primitives/section-heading.client";

const meta = {
  title: "Primitives/SectionHeading",
  component: SectionHeading,
  tags: ["autodocs"],
  args: { children: "登録端末" },
} satisfies Meta<typeof SectionHeading>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const First: Story = { args: { first: true } };
export const WithMeta: Story = { args: { meta: "2個の有効なセッション" } };

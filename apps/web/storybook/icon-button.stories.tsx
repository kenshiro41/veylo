import type { Meta, StoryObj } from "@storybook/react-vite";
import { fn } from "storybook/test";
import { IconButton } from "@/ui/primitives/icon-button.client";

const meta = {
  title: "Primitives/IconButton",
  component: IconButton,
  tags: ["autodocs"],
  args: { name: "star", label: "お気に入り", onClick: fn() },
} satisfies Meta<typeof IconButton>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const Row: Story = { args: { size: "row" } };
export const Small: Story = { args: { size: "sm" } };
export const Active: Story = { args: { active: true, "aria-pressed": true } };
export const Disabled: Story = { args: { disabled: true } };

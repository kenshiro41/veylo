import type { Meta, StoryObj } from "@storybook/react-vite";
import { Field } from "@/ui/primitives/field.client";

const meta = {
  title: "Primitives/Field",
  component: Field,
  tags: ["autodocs"],
  args: { label: "タイトル", children: <input placeholder="タイトルを入力" /> },
  parameters: {
    docs: { description: { component: "ラベルとネイティブのフォーム入力を組み合わせる。" } },
  },
} satisfies Meta<typeof Field>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const Disabled: Story = { args: { children: <input defaultValue="サンプル" disabled /> } };
export const Multiline: Story = { args: { label: "説明", children: <textarea rows={3} /> } };
export const Error: Story = {
  render: (args) => (
    <div>
      <Field {...args}>
        <input aria-invalid="true" aria-describedby="title-error" />
      </Field>
      <p id="title-error" role="alert">
        タイトルを入力してください
      </p>
    </div>
  ),
};

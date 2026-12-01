import type { Meta, StoryObj } from "@storybook/react-vite";
import { Button } from "@/ui/primitives/button.client";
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

export const ManualApprovalFallback: Story = {
  args: {
    summary: "手動で承認する",
    children: (
      <>
        <p>
          承認済みの端末で承認リンクを開き、表示された承認確認情報をこの端末に入力してください。
        </p>
        <Button label="承認リンクをコピー" />
        <Disclosure summary="リンクを開けない場合">
          <p>承認リクエストを直接渡して照合します。</p>
        </Disclosure>
      </>
    ),
  },
};

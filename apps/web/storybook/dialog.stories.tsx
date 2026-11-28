import type { Meta, StoryObj } from "@storybook/react-vite";
import { useState, type ComponentProps } from "react";
import { fn } from "storybook/test";
import { Button } from "@/ui/primitives/button.client";
import { Dialog } from "@/ui/primitives/dialog.client";

function DialogExample(args: ComponentProps<typeof Dialog>) {
  const [open, setOpen] = useState(false);
  const show = () => setOpen(true);
  const close = () => {
    setOpen(false);
    args.close();
  };
  return (
    <>
      <Button label="確認を開く" onClick={show} />
      {open && (
        <Dialog {...args} close={close}>
          {args.children}
          <Button label="確認" variant="primary" onClick={close} />
        </Dialog>
      )}
    </>
  );
}

const meta = {
  title: "Primitives/Dialog",
  component: Dialog,
  tags: ["autodocs"],
  args: { title: "確認", close: fn(), children: <p>変更内容を確認してください。</p> },
  render: (args) => <DialogExample {...args} />,
  parameters: {
    docs: { description: { component: "モーダルの開閉、Escape、フォーカスの復帰を確認する。" } },
  },
} satisfies Meta<typeof Dialog>;

export default meta;
type Story = StoryObj<typeof meta>;
export const Default: Story = {};

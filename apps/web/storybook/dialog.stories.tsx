import type { Meta, StoryObj } from "@storybook/react-vite";
import { useRef, useState, type ComponentProps } from "react";
import { fn } from "storybook/test";
import { Button } from "@/ui/primitives/button.client";
import { Dialog } from "@/ui/primitives/dialog.client";

function useDialogExample(onClose: () => void) {
  const [open, setOpen] = useState(false);
  const show = () => setOpen(true);
  const close = () => {
    setOpen(false);
    onClose();
  };
  return { open, show, close };
}

function DialogExample(args: ComponentProps<typeof Dialog>) {
  const { open, show, close } = useDialogExample(args.close);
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

function DialogWithReturnTarget(args: ComponentProps<typeof Dialog>) {
  const { open, show, close } = useDialogExample(args.close);
  const target = useRef<HTMLInputElement>(null);
  return (
    <>
      <input ref={target} aria-label="復帰先" />
      <Button label="確認を開く" onClick={show} />
      {open && (
        <Dialog {...args} close={close} finalFocus={target}>
          {args.children}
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
export const Large: Story = { args: { size: "lg" } };
export const Pending: Story = { args: { dismissible: false } };
export const ExplicitReturnFocus: Story = {
  render: (args) => <DialogWithReturnTarget {...args} />,
};

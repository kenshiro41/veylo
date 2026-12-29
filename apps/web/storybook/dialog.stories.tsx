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
export const LongFormContent: Story = {
  args: {
    title: "設定と確認",
    children: (
      <div>
        <p>
          画面高やソフトキーボード表示で縮んだ Visual Viewport
          内でも先頭から末尾の確定操作までスクロールできます。
        </p>
        <p>1. ローカルで暗号化された保管庫のバックアップを確認します。</p>
        <p>2. 復旧キーを安全な場所へ保管したことを再確認します。</p>
        <p>3. 共有ワークスペースの参加端末と権限設定を照合します。</p>
        <p>4. オフライン中の未送信変更が保持されていることを確認します。</p>
        <p>5. 変更履歴と添付ファイルの整合性を確認します。</p>
      </div>
    ),
  },
};

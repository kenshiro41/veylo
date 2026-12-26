import type { Meta, StoryObj } from "@storybook/react-vite";
import { useState } from "react";
import { Icon } from "@/ui/primitives/icon";
import { MenuDropdown, MenuItem, MenuRoot, MenuTrigger } from "@/ui/primitives/menu.client";
import styles from "./nested-menu.module.css";

function useSelectAction(label: string, onSelect: (label: string) => void) {
  return () => onSelect(label);
}

function SelectableMenuItem({
  label,
  onSelect,
}: {
  label: string;
  onSelect: (label: string) => void;
}) {
  const handleClick = useSelectAction(label, onSelect);
  return (
    <MenuItem className={styles.item} onClick={handleClick}>
      {label}
    </MenuItem>
  );
}

function NestedMenuDemo() {
  const [selected, setSelected] = useState("未選択");
  return (
    <div>
      <MenuRoot placement="bottom-start">
        <MenuTrigger className={styles.trigger}>操作メニューを開く</MenuTrigger>
        <MenuDropdown className={styles.menu} gutter={4} unmountOnHide>
          <MenuRoot placement="right-start">
            <MenuItem subTrigger className={styles.item}>
              <span>ブロック色</span>
              <Icon name="chevron" size={14} />
            </MenuItem>
            <MenuDropdown className={styles.menu} gutter={4} unmountOnHide>
              <SelectableMenuItem label="標準" onSelect={setSelected} />
              <MenuRoot placement="right-start">
                <MenuItem subTrigger className={styles.item}>
                  <span>強調色</span>
                  <Icon name="chevron" size={14} />
                </MenuItem>
                <MenuDropdown className={styles.menu} gutter={4} unmountOnHide>
                  <SelectableMenuItem label="ブルー" onSelect={setSelected} />
                  <SelectableMenuItem label="グリーン" onSelect={setSelected} />
                </MenuDropdown>
              </MenuRoot>
              <SelectableMenuItem label="グレー" onSelect={setSelected} />
            </MenuDropdown>
          </MenuRoot>
          <SelectableMenuItem label="複製" onSelect={setSelected} />
          <SelectableMenuItem label="削除" onSelect={setSelected} />
        </MenuDropdown>
      </MenuRoot>
      <p className={styles.status}>選択結果: {selected}</p>
    </div>
  );
}

const meta = {
  title: "Primitives/NestedMenu",
  component: NestedMenuDemo,
  tags: ["autodocs"],
  parameters: {
    docs: {
      description: {
        component: "Safe Triangle による hover intent 制御を備えた 3 階層メニューのデモ。",
      },
    },
  },
} satisfies Meta<typeof NestedMenuDemo>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};

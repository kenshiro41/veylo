import { isMacPlatform } from "@/ui/keyboard-shortcuts";
import { SectionHeading } from "@/ui/primitives/section-heading.client";
import styles from "./shortcut-list.module.css";

function ShortcutRows({ rows }: { rows: [string, string][] }) {
  return (
    <dl className={styles.rows}>
      {rows.map(([label, keys]) => (
        <div key={label}>
          <dt>{label}</dt>
          <dd>
            <kbd>{keys}</kbd>
          </dd>
        </div>
      ))}
    </dl>
  );
}

export function ShortcutList() {
  const mac = isMacPlatform();
  const mod = mac ? "⌘" : "Ctrl+";
  return (
    <>
      <SectionHeading first>移動と検索</SectionHeading>
      <ShortcutRows
        rows={[
          ["ページへ移動", mod + "K"],
          ["今日のノートを開く", mac ? "⌘⇧Y" : "Ctrl+Shift+Y"],
          ["ページツリーで上下に移動", mac ? "⌥↑ / ⌥↓" : "Alt+↑ / Alt+↓"],
          ["ページ内を検索", mod + "F"],
          ["検索と置換", mac ? "⌘⌥F" : "Ctrl+H"],
          ["ショートカット一覧（入力欄の外）", "?"],
        ]}
      />
      <SectionHeading>本文の編集</SectionHeading>
      <ShortcutRows
        rows={[
          ["ブロックを複製", mod + "D"],
          ["ブロックを削除", mac ? "⌘⇧⌫" : "Ctrl+Shift+Backspace"],
          ["選択した文字にリンクを追加", mod + "K"],
          ["元に戻す", mod + "Z"],
          ["やり直す", mac ? "⌘⇧Z" : "Ctrl+Shift+Z"],
          ["ブロックメニュー", "/"],
        ]}
      />
    </>
  );
}

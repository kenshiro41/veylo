import { useState, type MouseEvent } from "react";
import { createFromTemplate } from "@/application/vault.client";
import { useAsyncAction } from "@/ui/hooks/use-async-action";
import { sameTreeItems, useVaultSelector } from "@/ui/hooks/use-vault-selector";
import { displayPageTitle, type SidebarPanel } from "@/ui/panel";
import { Icon } from "@/ui/primitives/icon";
import { IconButton } from "@/ui/primitives/icon-button.client";
import type { Item } from "@veylo/core";
import styles from "@/ui/pages/sidebar.module.css";

function useTemplateList({
  choose,
  panel,
  readOnly,
}: {
  choose: (item: Item) => void;
  panel: SidebarPanel;
  readOnly: boolean;
}) {
  const [open, setOpen] = useState(false);
  const { busy, perform } = useAsyncAction();
  const templates = useVaultSelector(
    (state) => state.items.filter((item) => item.template),
    (a, b) => sameTreeItems(a, b, false, false),
  );
  const toggle = () => setOpen(!open);
  const row = (item: Item) => {
    const title = displayPageTitle(item.title);
    const edit = () => choose(item);
    const create = () => perform(() => createFromTemplate(item.id));
    const remove = (event: MouseEvent<HTMLButtonElement>) => {
      choose(item);
      panel("delete", event.currentTarget);
    };
    return { item, title, edit, create, remove };
  };
  return {
    open,
    toggle,
    busy,
    templates: open ? templates.map(row) : [],
    available: templates.length > 0,
    readOnly,
  };
}
export function TemplateList(props: Parameters<typeof useTemplateList>[0]) {
  const { open, toggle, busy, templates, available, readOnly } = useTemplateList(props);
  if (!available) return null;
  return (
    <section aria-label="テンプレート一覧">
      <button type="button" className={styles.navButton} aria-expanded={open} onClick={toggle}>
        <Icon name="template" />
        <span>テンプレート</span>
        <Icon name={open ? "down" : "chevron"} />
      </button>
      {templates.map(({ item, title, edit, create, remove }) => {
        return (
          <div key={item.id} className={styles.templateRow}>
            <button
              type="button"
              className={styles.navButton}
              aria-label={readOnly || item.locked ? `${title}を開く` : `${title}を編集`}
              onClick={edit}
            >
              {item.icon}
              <span>{title}</span>
            </button>
            {!readOnly && (
              <>
                <IconButton
                  name="plus"
                  size="sm"
                  label={`${title}からページを作成`}
                  disabled={busy}
                  onClick={create}
                />
                {!item.locked && (
                  <IconButton name="trash" size="sm" label={`${title}を削除`} onClick={remove} />
                )}
              </>
            )}
          </div>
        );
      })}
    </section>
  );
}

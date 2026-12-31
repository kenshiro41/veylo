import type { ComponentProps, RefObject } from "react";
import { duplicatePage, saveTemplate, updatePage } from "@/application/vault.client";
import type { DocumentItem } from "@/ui/editor/document.client";
import { MarkdownAction } from "@/ui/editor/markdown-action.client";
import { ShareAction } from "@/ui/editor/share-dialog.client";
import { run } from "@/ui/hooks/use-async-action";
import type { OpenPanel } from "@/ui/panel";
import { IconButton } from "@/ui/primitives/icon-button.client";
import styles from "@/ui/editor/document.module.css";

function useDocumentActionsModel(item: DocumentItem, panel: OpenPanel) {
  const favorite = () =>
    run(() => updatePage(item.id, (current) => ({ favorite: !current.favorite })));
  const toggleLock = () => {
    if (!item.locked) window.dispatchEvent(new Event("veylo:flush"));
    run(() => updatePage(item.id, (current) => ({ locked: !current.locked })));
  };
  const history: NonNullable<ComponentProps<"button">["onClick"]> = (event) =>
    panel("history", { origin: event.currentTarget });
  const duplicate = () => run(() => duplicatePage(item.id));
  const saveAsTemplate = () => run(() => saveTemplate(item.id));
  const remove = () => panel("delete");
  return { favorite, toggleLock, history, duplicate, saveAsTemplate, remove };
}

export function DocumentActions({
  item,
  panel,
  readOnly,
  workspaceWritable,
  docReady,
  searchOpen,
  searchTriggerRef,
  onToggleSearch,
}: {
  item: DocumentItem;
  panel: OpenPanel;
  readOnly: boolean;
  workspaceWritable: boolean;
  docReady: boolean;
  searchOpen: boolean;
  searchTriggerRef: RefObject<HTMLButtonElement | null>;
  onToggleSearch: () => void;
}) {
  const { favorite, toggleLock, history, duplicate, saveAsTemplate, remove } =
    useDocumentActionsModel(item, panel);
  return (
    <div className={styles.actions}>
      <DocumentBadges item={item} />
      <IconButton
        ref={searchTriggerRef}
        name="search"
        size="row"
        label="ページ内を検索"
        active={searchOpen}
        aria-expanded={searchOpen}
        aria-controls="document-search-bar"
        onClick={onToggleSearch}
      />
      {workspaceWritable && (
        <>
          <IconButton
            name={item.locked ? "lock" : "unlock"}
            size="row"
            label={item.locked ? "ページのロックを解除" : "ページをロック"}
            active={item.locked}
            aria-pressed={item.locked}
            onClick={toggleLock}
          />
          <IconButton
            name="star"
            size="row"
            label="お気に入りに切り替え"
            active={item.favorite}
            aria-pressed={item.favorite}
            onClick={favorite}
          />
          {!item.template && (
            <IconButton
              name="template"
              size="row"
              label="テンプレートとして保存"
              disabled={!docReady}
              onClick={saveAsTemplate}
            />
          )}
          <IconButton
            name="copy"
            size="row"
            label="ページを複製"
            disabled={!docReady}
            onClick={duplicate}
          />
        </>
      )}
      <MarkdownAction pageId={item.id} />
      {workspaceWritable && <ShareAction pageId={item.id} />}
      <IconButton name="history" size="row" label="変更履歴" onClick={history} />
      {!readOnly && <IconButton name="trash" size="row" label="削除" onClick={remove} />}
    </div>
  );
}

function DocumentBadges({ item }: { item: DocumentItem }) {
  return (
    <>
      {item.template && <span className={styles.lockBadge}>テンプレート</span>}
      {item.locked && (
        <span className={styles.lockBadge} data-testid="page-lock-badge">
          ロック中
        </span>
      )}
    </>
  );
}

import type { ComponentProps, RefObject } from "react";
import { saveTemplate, updatePage } from "@/application/vault.client";
import type { DocumentItem } from "@/ui/editor/document.client";
import { MarkdownAction } from "@/ui/editor/markdown-action.client";
import { CommentAction } from "@/ui/editor/page-comments.client";
import { PagePresence } from "@/ui/editor/page-presence.client";
import { SuggestionActions } from "@/ui/editor/page-suggestions.client";
import { ShareAction } from "@/ui/editor/share-dialog.client";
import { run } from "@/ui/hooks/use-async-action";
import type { OpenPanel } from "@/ui/panel";
import { Icon } from "@/ui/primitives/icon";
import { IconButton } from "@/ui/primitives/icon-button.client";
import styles from "@/ui/editor/document.module.css";

type DocumentActionsProps = {
  item: DocumentItem;
  panel: OpenPanel;
  readOnly: boolean;
  workspaceWritable: boolean;
  docReady: boolean;
  searchOpen: boolean;
  searchTriggerRef: RefObject<HTMLButtonElement | null>;
  onToggleSearch: () => void;
  outlineOpen: boolean;
  outlineTriggerRef: RefObject<HTMLButtonElement | null>;
  onToggleOutline: () => void;
  suggestionMode?: boolean;
  onToggleSuggestionMode?: () => void;
};

function useDocumentActionsModel(item: DocumentItem, panel: OpenPanel) {
  const favorite = () =>
    run(() => updatePage(item.id, (current) => ({ favorite: !current.favorite })));
  const toggleLock = () => {
    if (!item.locked) window.dispatchEvent(new Event("veylo:flush"));
    run(() => updatePage(item.id, (current) => ({ locked: !current.locked })));
  };
  const history: NonNullable<ComponentProps<"button">["onClick"]> = (event) =>
    panel("history", { origin: event.currentTarget });
  const duplicate = () => panel("duplicate");
  const saveAsTemplate = () => run(() => saveTemplate(item.id));
  const remove = () => panel("delete");
  return { favorite, toggleLock, history, duplicate, saveAsTemplate, remove };
}

function WritableDocumentActions({
  item,
  docReady,
  onToggleLock,
  onFavorite,
  onSaveAsTemplate,
  onDuplicate,
}: {
  item: DocumentItem;
  docReady: boolean;
  onToggleLock: () => void;
  onFavorite: () => void;
  onSaveAsTemplate: () => void;
  onDuplicate: () => void;
}) {
  return (
    <>
      <IconButton
        name={item.locked ? "lock" : "unlock"}
        size="row"
        label={item.locked ? "ページのロックを解除" : "ページをロック"}
        active={item.locked}
        aria-pressed={item.locked}
        onClick={onToggleLock}
      />
      <IconButton
        name="star"
        size="row"
        label={item.favorite ? "お気に入りから外す" : "お気に入りに追加"}
        active={item.favorite}
        aria-pressed={item.favorite}
        onClick={onFavorite}
      />
      {!item.template && (
        <IconButton
          name="template"
          size="row"
          label="テンプレートとして保存"
          disabled={!docReady}
          onClick={onSaveAsTemplate}
        />
      )}
      <IconButton
        name="copy"
        size="row"
        label="ページを複製"
        disabled={!docReady}
        onClick={onDuplicate}
      />
    </>
  );
}

const noop = () => {};

export function DocumentActions({
  item,
  panel,
  readOnly,
  workspaceWritable,
  docReady,
  searchOpen,
  searchTriggerRef,
  onToggleSearch,
  outlineOpen,
  outlineTriggerRef,
  onToggleOutline,
  suggestionMode = false,
  onToggleSuggestionMode = noop,
}: DocumentActionsProps) {
  const { favorite, toggleLock, history, duplicate, saveAsTemplate, remove } =
    useDocumentActionsModel(item, panel);
  return (
    <div className={styles.actions}>
      {docReady && <PagePresence pageId={item.id} />}
      <DocumentBadges item={item} suggestionMode={suggestionMode} />
      {docReady && (
        <SuggestionActions
          pageId={item.id}
          readOnly={readOnly}
          suggestionMode={suggestionMode}
          onToggleSuggestionMode={onToggleSuggestionMode}
        />
      )}
      {docReady && <CommentAction pageId={item.id} readOnly={readOnly} />}
      <IconButton
        ref={outlineTriggerRef}
        name="toc"
        size="row"
        label="アウトライン"
        active={outlineOpen}
        aria-expanded={outlineOpen}
        aria-controls="document-outline-panel"
        onClick={onToggleOutline}
      />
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
        <WritableDocumentActions
          item={item}
          docReady={docReady}
          onToggleLock={toggleLock}
          onFavorite={favorite}
          onSaveAsTemplate={saveAsTemplate}
          onDuplicate={duplicate}
        />
      )}
      <MarkdownAction pageId={item.id} />
      {workspaceWritable && <ShareAction pageId={item.id} />}
      <IconButton name="history" size="row" label="変更履歴" onClick={history} />
      {!readOnly && <IconButton name="trash" size="row" label="ゴミ箱へ移動" onClick={remove} />}
    </div>
  );
}

function DocumentBadges({ item, suggestionMode }: { item: DocumentItem; suggestionMode: boolean }) {
  return (
    <>
      {item.template && <span className={styles.lockBadge}>テンプレート</span>}
      {suggestionMode && (
        <span className={styles.lockBadge} data-testid="suggestion-mode-badge">
          提案モード
        </span>
      )}
      {item.locked && (
        <span className={styles.lockBadge} data-testid="page-lock-badge">
          ロック中
        </span>
      )}
    </>
  );
}

export function DocumentReadOnlyFooter({
  workspaceReadOnly,
  loading,
}: {
  workspaceReadOnly: boolean;
  loading: boolean;
}) {
  return (
    <div className={styles.footer} data-testid="document-readonly-footer">
      <Icon name="lock" size={14} />
      <span>{workspaceReadOnly || loading ? "閲覧のみ" : "ロック中（閲覧のみ）"}</span>
    </div>
  );
}

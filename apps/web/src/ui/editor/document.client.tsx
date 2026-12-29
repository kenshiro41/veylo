import {
  type ComponentProps,
  lazy,
  type RefObject,
  Suspense,
  useEffect,
  useRef,
  useState,
} from "react";
import {
  add,
  ensurePageDocument,
  hasPageDocument,
  isWorkspaceReadOnly,
  report,
  updatePage,
  useVault,
} from "@/application/vault.client";
import { PageProperties } from "@/ui/editor/document-properties.client";
import { DocumentSearchBar, PageTitleInput } from "@/ui/editor/document-search.client";
import type { EditorBodyHandle } from "@/ui/editor/editor-desktop-hooks.client";
import { useDocumentPositionMemory } from "@/ui/editor/editor-position-memory.client";
import { MarkdownAction } from "@/ui/editor/markdown-action.client";
import { PageBacklinks } from "@/ui/editor/page-backlinks.client";
import { ShareAction } from "@/ui/editor/share-dialog.client";
import { useDocumentSearch } from "@/ui/editor/use-document-search.client";
import { run } from "@/ui/hooks/use-async-action";
import { type OpenPanel } from "@/ui/panel";
import { Button } from "@/ui/primitives/button.client";
import { Icon } from "@/ui/primitives/icon";
import { IconButton } from "@/ui/primitives/icon-button.client";
import { type Item } from "@veylo/core";
import styles from "@/ui/editor/document.module.css";

const Editor = lazy(() => import("@/ui/editor/editor.client"));
export type DocumentItem = Pick<Item, "id" | "title" | "icon" | "favorite" | "locked" | "parentId">;
const createPage = () => run(() => add());

function usePageTitle(item: DocumentItem) {
  return (title: string) => {
    run(() => updatePage(item.id, { title }));
  };
}

function usePageDocumentReady(itemId: string, loading: boolean) {
  const [tick, setTick] = useState(0);
  const docReady = tick >= 0 && hasPageDocument(itemId);
  useEffect(() => {
    if (loading || docReady) return;
    let active = true;
    ensurePageDocument(itemId)
      .then(() => {
        if (active) setTick((value) => value + 1);
        return;
      })
      .catch((error: unknown) => {
        if (active) report(error);
      });
    return () => {
      active = false;
    };
  }, [itemId, loading, docReady]);
  return docReady;
}

export default function Document({
  item,
  missing = false,
  dark,
  panel,
}: {
  item: DocumentItem | undefined;
  missing?: boolean;
  dark: boolean;
  panel: OpenPanel;
}) {
  const workspaceReadOnly = useVault(isWorkspaceReadOnly);
  if (!item) return <EmptyDocument missing={missing} readOnly={workspaceReadOnly} />;
  return (
    <DocumentView
      key={item.id}
      item={item}
      dark={dark}
      panel={panel}
      workspaceReadOnly={workspaceReadOnly}
    />
  );
}

function useDocumentViewModel(item: DocumentItem, workspaceReadOnly: boolean) {
  const changeTitle = usePageTitle(item);
  const loading = useVault((state) => state.uncachedPages.has(item.id));
  const workspaceWritable = !workspaceReadOnly && !loading;
  const readOnly = !workspaceWritable || item.locked;
  const docReady = usePageDocumentReady(item.id, loading);
  const titleInputRef = useRef<HTMLTextAreaElement>(null);
  const searchTriggerRef = useRef<HTMLButtonElement>(null);
  const bodyHandleRef = useRef<EditorBodyHandle | null>(null);
  const search = useDocumentSearch({
    title: item.title,
    readOnly,
    onCommitTitle: readOnly ? undefined : changeTitle,
    titleInputRef,
    triggerRef: searchTriggerRef,
  });
  const { onBodySelectionChange } = useDocumentPositionMemory({
    itemId: item.id,
    readOnly,
    docReady,
    titleInputRef,
    bodyHandleRef,
  });
  const handleBodyHandleChange = (handle: EditorBodyHandle | null) => {
    bodyHandleRef.current = handle;
  };
  const focusBodyFromTitle = () => {
    bodyHandleRef.current?.focusStart();
  };
  return {
    changeTitle,
    loading,
    workspaceWritable,
    readOnly,
    docReady,
    titleInputRef,
    searchTriggerRef,
    search,
    onBodySelectionChange,
    handleBodyHandleChange,
    focusBodyFromTitle,
  };
}

function DocumentSearchOverlay({ search }: { search: ReturnType<typeof useDocumentSearch> }) {
  if (!search.open) return null;
  return (
    <DocumentSearchBar
      query={search.query}
      activeIndex={search.activeIndex}
      total={search.total}
      inputRef={search.inputRef}
      onQueryChange={search.changeQuery}
      onNext={search.nextMatch}
      onPrev={search.prevMatch}
      onClose={search.closeSearch}
      canReplace={search.canReplace}
      replaceOpen={search.replaceOpen}
      replacement={search.replacement}
      replaceNotice={search.replaceNotice}
      canReplaceCurrent={search.canReplaceCurrent}
      canReplaceAll={search.canReplaceAll}
      replaceInputRef={search.replaceInputRef}
      onToggleReplace={search.toggleReplace}
      onReplacementChange={search.changeReplacement}
      onReplaceCurrent={search.replaceCurrent}
      onReplaceAll={search.replaceAll}
    />
  );
}

function DocumentView({
  item,
  dark,
  panel,
  workspaceReadOnly,
}: {
  item: DocumentItem;
  dark: boolean;
  panel: OpenPanel;
  workspaceReadOnly: boolean;
}) {
  const locked = item.locked;
  const {
    changeTitle,
    loading,
    workspaceWritable,
    readOnly,
    docReady,
    titleInputRef,
    searchTriggerRef,
    search,
    onBodySelectionChange,
    handleBodyHandleChange,
    focusBodyFromTitle,
  } = useDocumentViewModel(item, workspaceReadOnly);

  return (
    <article className={styles.document} data-testid="document" data-locked={locked || undefined}>
      <DocumentSearchOverlay search={search} />
      <div className={styles.headerRow}>
        <PageIcon item={item} readOnly={readOnly} />
        <DocumentActions
          item={item}
          panel={panel}
          readOnly={readOnly}
          workspaceWritable={workspaceWritable}
          searchOpen={search.open}
          searchTriggerRef={searchTriggerRef}
          onToggleSearch={search.toggleSearch}
        />
      </div>
      <PageTitleInput
        title={item.title}
        readOnly={readOnly}
        onCommit={changeTitle}
        onFocusBody={focusBodyFromTitle}
        inputRef={titleInputRef}
        matches={search.titleMatches}
        activeMatch={search.activeMatch}
      />
      <PageProperties item={item} readOnly={readOnly} />
      <hr className={styles.rule} data-testid="document-rule" />
      <DocumentBodySection
        item={item}
        dark={dark}
        loading={loading}
        docReady={docReady}
        readOnly={readOnly}
        onSearchTargetChange={search.setSearchTarget}
        onReplaceTargetChange={search.setReplaceTarget}
        onBodyHandleChange={handleBodyHandleChange}
        onBodySelectionChange={onBodySelectionChange}
      />
      <PageBacklinks pageId={item.id} />
      {readOnly && (
        <div className={styles.footer} data-testid="document-readonly-footer">
          <Icon name="lock" size={14} />
          <span>{workspaceReadOnly || loading ? "閲覧のみ" : "ロック中（閲覧のみ）"}</span>
        </div>
      )}
    </article>
  );
}

function DocumentBodySection({
  item,
  dark,
  loading,
  docReady,
  readOnly,
  onSearchTargetChange,
  onReplaceTargetChange,
  onBodyHandleChange,
  onBodySelectionChange,
}: {
  item: DocumentItem;
  dark: boolean;
  loading: boolean;
  docReady: boolean;
  readOnly: boolean;
  onSearchTargetChange: ComponentProps<typeof Editor>["onSearchTargetChange"];
  onReplaceTargetChange: ComponentProps<typeof Editor>["onReplaceTargetChange"];
  onBodyHandleChange: ComponentProps<typeof Editor>["onBodyHandleChange"];
  onBodySelectionChange: ComponentProps<typeof Editor>["onBodySelectionChange"];
}) {
  return (
    <>
      <output className={styles.statusText}>
        {loading ? "ページ本文の同期を待っています…" : !docReady ? "エディタを開いています…" : ""}
      </output>
      {!loading && docReady && (
        <Suspense fallback={<output className={styles.statusText}>エディタを開いています…</output>}>
          <Editor
            key={item.id}
            item={item}
            dark={dark}
            readOnly={readOnly}
            onSearchTargetChange={onSearchTargetChange}
            onReplaceTargetChange={onReplaceTargetChange}
            onBodyHandleChange={onBodyHandleChange}
            onBodySelectionChange={onBodySelectionChange}
          />
        </Suspense>
      )}
    </>
  );
}

function useDocumentActionsModel({ item, panel }: { item: DocumentItem; panel: OpenPanel }) {
  const favorite = () =>
    run(() => updatePage(item.id, (current) => ({ favorite: !current.favorite })));
  const toggleLock = () => {
    if (!item.locked) window.dispatchEvent(new Event("veylo:flush"));
    run(() => updatePage(item.id, (current) => ({ locked: !current.locked })));
  };
  const history: NonNullable<ComponentProps<"button">["onClick"]> = (event) =>
    panel("history", { origin: event.currentTarget });
  const remove = () => panel("delete");
  return { item, favorite, toggleLock, history, remove };
}

function DocumentActions({
  item,
  panel,
  readOnly,
  workspaceWritable,
  searchOpen,
  searchTriggerRef,
  onToggleSearch,
}: {
  item: DocumentItem;
  panel: OpenPanel;
  readOnly: boolean;
  workspaceWritable: boolean;
  searchOpen: boolean;
  searchTriggerRef: RefObject<HTMLButtonElement | null>;
  onToggleSearch: () => void;
}) {
  const { favorite, toggleLock, history, remove } = useDocumentActionsModel({ item, panel });
  return (
    <div className={styles.actions}>
      {item.locked && (
        <span className={styles.lockBadge} data-testid="page-lock-badge">
          ロック中
        </span>
      )}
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
        <IconButton
          name={item.locked ? "lock" : "unlock"}
          size="row"
          label={item.locked ? "ページのロックを解除" : "ページをロック"}
          active={item.locked}
          aria-pressed={item.locked}
          onClick={toggleLock}
        />
      )}
      {workspaceWritable && (
        <IconButton
          name="star"
          size="row"
          label="お気に入りに切り替え"
          active={item.favorite}
          aria-pressed={item.favorite}
          onClick={favorite}
        />
      )}
      <MarkdownAction pageId={item.id} />
      {workspaceWritable && <ShareAction pageId={item.id} />}
      <IconButton name="history" size="row" label="変更履歴" onClick={history} />
      {!readOnly && <IconButton name="trash" size="row" label="削除" onClick={remove} />}
    </div>
  );
}

function usePageIconModel({ item }: { item: DocumentItem }) {
  const changeIcon = () => {
    const icons = ["📄", "🌿", "💡", "📚", "☕", "✦"];
    run(() =>
      updatePage(item.id, (current) => ({
        icon: icons[(icons.indexOf(current.icon) + 1) % icons.length],
      })),
    );
  };
  return { changeIcon, item };
}

function PageIcon({ item, readOnly }: { item: DocumentItem; readOnly: boolean }) {
  const { changeIcon } = usePageIconModel({ item });
  return (
    <button
      type="button"
      className={styles.iconButton}
      aria-label="ページアイコンを変更"
      onClick={changeIcon}
      disabled={readOnly}
    >
      {item.icon}
    </button>
  );
}

function EmptyDocument({ missing, readOnly }: { missing: boolean; readOnly: boolean }) {
  return (
    <div className={styles.emptyState}>
      <div className={styles.emptyIcon} aria-hidden="true">
        <Icon name="note" size={20} />
      </div>
      <h1>{missing ? "ページを開けません" : "ページがありません"}</h1>
      <p>
        {missing
          ? "ページが見つからないか、アクセス権限がありません。サイドバーからページを選択してください。"
          : readOnly
            ? "このワークスペースは閲覧のみです。"
            : "ページを作成してメモを追加できます。"}
      </p>
      {!readOnly && (
        <Button
          label="ページを作成"
          variant="primary"
          icon={<Icon name="plus" />}
          onClick={createPage}
        />
      )}
    </div>
  );
}

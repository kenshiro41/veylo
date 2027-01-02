import { Popover, PopoverDisclosure, usePopoverStore } from "@ariakit/react";
import { lazy, Suspense, useEffect, useRef, useState } from "react";
import {
  cloneStandardTemplateBlocks,
  deriveStandardTemplateMetadataChanges,
  type StandardPageTemplate,
} from "@/application/pages/standard-templates";
import {
  add,
  createFromStandardTemplate,
  ensurePageDocument,
  hasPageDocument,
  isWorkspaceReadOnly,
  report,
  updatePage,
  useVault,
} from "@/application/vault.client";
import { DocumentActions, DocumentReadOnlyFooter } from "@/ui/editor/document-actions.client";
import { DocumentOutlinePanel } from "@/ui/editor/document-outline.client";
import { PageProperties } from "@/ui/editor/document-properties.client";
import { DocumentSearchBar, PageTitleInput } from "@/ui/editor/document-search.client";
import type { EditorBodyHandle } from "@/ui/editor/editor-desktop-hooks.client";
import { useDocumentPositionMemory } from "@/ui/editor/editor-position-memory.client";
import { PageBacklinks } from "@/ui/editor/page-backlinks.client";
import { useSuggestionMode } from "@/ui/editor/page-suggestions.client";
import { PageTemplateStarter } from "@/ui/editor/page-template-starter.client";
import { useDocumentOutline } from "@/ui/editor/use-document-outline.client";
import { useDocumentSearch } from "@/ui/editor/use-document-search.client";
import { run } from "@/ui/hooks/use-async-action";
import { useMediaQuery } from "@/ui/hooks/use-media-query";
import { type OpenPanel } from "@/ui/panel";
import { Button } from "@/ui/primitives/button.client";
import { Icon } from "@/ui/primitives/icon";
import { type Item } from "@veylo/core";
import styles from "@/ui/editor/document.module.css";

const loadEditor = () => import("@/ui/editor/editor.client");
const Editor = lazy(loadEditor);
const EmojiPicker = lazy(async () => ({ default: (await loadEditor()).EmojiPicker }));
export type DocumentItem = Pick<
  Item,
  "id" | "title" | "icon" | "favorite" | "locked" | "template" | "parentId"
>;
const createPage = () => run(() => add());
const createStandardTemplatePage = (template: StandardPageTemplate) =>
  run(() => createFromStandardTemplate(template.id));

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
    loadEditor().catch(() => {});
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
  const [outlineOpen, setOutlineOpen] = useState(false);
  if (!item) return <EmptyDocument missing={missing} readOnly={workspaceReadOnly} />;
  return (
    <DocumentView
      key={item.id}
      item={item}
      dark={dark}
      panel={panel}
      workspaceReadOnly={workspaceReadOnly}
      outlineOpen={outlineOpen}
      setOutlineOpen={setOutlineOpen}
    />
  );
}

const floatingOutlineQuery = "(max-width: 1199px)";

function useDocumentViewModel({
  item,
  workspaceReadOnly,
  outlineOpen,
  setOutlineOpen,
}: {
  item: DocumentItem;
  workspaceReadOnly: boolean;
  outlineOpen: boolean;
  setOutlineOpen: (next: boolean) => void;
}) {
  const changeTitle = usePageTitle(item);
  const loading = useVault((state) => state.uncachedPages.has(item.id));
  const workspaceWritable = !workspaceReadOnly && !loading;
  const readOnly = !workspaceWritable || item.locked;
  const docReady = usePageDocumentReady(item.id, loading);
  const [emptyBody, setEmptyBody] = useState(false);
  const floatingOutline = useMediaQuery(floatingOutlineQuery);
  const titleInputRef = useRef<HTMLTextAreaElement>(null);
  const searchTriggerRef = useRef<HTMLButtonElement>(null);
  const outlineTriggerRef = useRef<HTMLButtonElement>(null);
  const bodyHandleRef = useRef<EditorBodyHandle | null>(null);
  const search = useDocumentSearch({
    title: item.title,
    readOnly,
    onCommitTitle: readOnly ? undefined : changeTitle,
    titleInputRef,
    triggerRef: searchTriggerRef,
  });
  const outline = useDocumentOutline({
    open: outlineOpen,
    setOpen: setOutlineOpen,
    triggerRef: outlineTriggerRef,
    floating: floatingOutline,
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
  const emptyStarterVisible = !readOnly && !item.template && emptyBody;
  const applyStandardTemplate = (template: StandardPageTemplate) => {
    const applied = bodyHandleRef.current?.replaceEmptyBody(cloneStandardTemplateBlocks(template));
    if (!applied) return;
    window.dispatchEvent(new Event("veylo:flush"));
    const changes = deriveStandardTemplateMetadataChanges(item, template);
    if (changes.title !== undefined || changes.icon !== undefined) {
      run(() =>
        updatePage(item.id, (current) => deriveStandardTemplateMetadataChanges(current, template)),
      );
    }
  };
  return {
    changeTitle,
    loading,
    workspaceWritable,
    readOnly,
    docReady,
    emptyStarterVisible,
    setEmptyBody,
    applyStandardTemplate,
    floatingOutline,
    titleInputRef,
    searchTriggerRef,
    outlineTriggerRef,
    search,
    outline,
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

type DocumentViewProps = {
  item: DocumentItem;
  dark: boolean;
  panel: OpenPanel;
  workspaceReadOnly: boolean;
  outlineOpen: boolean;
  setOutlineOpen: (next: boolean) => void;
};

function DocumentView({
  item,
  dark,
  panel,
  workspaceReadOnly,
  outlineOpen,
  setOutlineOpen,
}: DocumentViewProps) {
  const vm = useDocumentViewModel({ item, workspaceReadOnly, outlineOpen, setOutlineOpen });
  const { suggestionMode, toggleSuggestionMode } = useSuggestionMode(vm.readOnly);
  const dockedOutlineOpen = vm.outline.open && !vm.floatingOutline;
  return (
    <div
      className={styles.documentShell}
      data-outline-docked={dockedOutlineOpen ? "true" : undefined}
    >
      <article
        className={styles.document}
        data-testid="document"
        data-locked={item.locked || undefined}
      >
        <DocumentSearchOverlay search={vm.search} />
        <div className={styles.headerRow}>
          <PageIcon key={String(vm.readOnly)} item={item} readOnly={vm.readOnly} />
          <DocumentActions
            item={item}
            panel={panel}
            readOnly={vm.readOnly}
            workspaceWritable={vm.workspaceWritable}
            docReady={vm.docReady}
            searchOpen={vm.search.open}
            searchTriggerRef={vm.searchTriggerRef}
            onToggleSearch={vm.search.toggleSearch}
            outlineOpen={vm.outline.open}
            outlineTriggerRef={vm.outlineTriggerRef}
            onToggleOutline={vm.outline.toggleOutline}
            suggestionMode={suggestionMode}
            onToggleSuggestionMode={toggleSuggestionMode}
          />
        </div>
        <PageTitleInput
          title={item.title}
          readOnly={vm.readOnly}
          onCommit={vm.changeTitle}
          onFocusBody={vm.focusBodyFromTitle}
          inputRef={vm.titleInputRef}
          matches={vm.search.titleMatches}
          activeMatch={vm.search.activeMatch}
        />
        <PageProperties item={item} readOnly={vm.readOnly} />
        <hr className={styles.rule} data-testid="document-rule" />
        <DocumentBodySection dark={dark} item={item} vm={vm} suggestionMode={suggestionMode} />
        <PageBacklinks pageId={item.id} />
        {vm.readOnly && (
          <DocumentReadOnlyFooter workspaceReadOnly={workspaceReadOnly} loading={vm.loading} />
        )}
      </article>
      {vm.outline.open && (
        <DocumentOutlinePanel
          headings={vm.outline.headings}
          activeId={vm.outline.activeId}
          onSelect={vm.outline.selectHeading}
          onClose={vm.outline.closeOutline}
          floating={vm.floatingOutline}
          triggerRef={vm.outlineTriggerRef}
        />
      )}
    </div>
  );
}

function DocumentBodySection({
  item,
  dark,
  vm,
  suggestionMode,
}: {
  item: DocumentItem;
  dark: boolean;
  vm: ReturnType<typeof useDocumentViewModel>;
  suggestionMode: boolean;
}) {
  return (
    <>
      <output className={styles.statusText}>
        {vm.loading
          ? "ページ本文の同期を待っています…"
          : !vm.docReady
            ? "エディタを開いています…"
            : ""}
      </output>
      {!vm.loading && vm.docReady && (
        <Suspense fallback={<output className={styles.statusText}>エディタを開いています…</output>}>
          <Editor
            key={item.id}
            item={item}
            dark={dark}
            readOnly={vm.readOnly}
            suggestionMode={suggestionMode}
            emptyStarterVisible={vm.emptyStarterVisible}
            onEmptyBodyChange={vm.setEmptyBody}
            onSearchTargetChange={vm.search.setSearchTarget}
            onReplaceTargetChange={vm.search.setReplaceTarget}
            onOutlineTargetChange={vm.outline.setOutlineTarget}
            onBodyHandleChange={vm.handleBodyHandleChange}
            onBodySelectionChange={vm.onBodySelectionChange}
          />
          {vm.emptyStarterVisible && <PageTemplateStarter onSelect={vm.applyStandardTemplate} />}
        </Suspense>
      )}
    </>
  );
}

function usePageIconModel(item: DocumentItem) {
  const popover = usePopoverStore({ placement: "bottom-start" });
  const changeIcon = (icon: string) => {
    popover.hide();
    run(() => updatePage(item.id, { icon }));
  };
  const resetIcon = () => changeIcon("📄");
  return { popover, changeIcon, resetIcon };
}

function PageIcon({ item, readOnly }: { item: DocumentItem; readOnly: boolean }) {
  const { popover, changeIcon, resetIcon } = usePageIconModel(item);
  return (
    <>
      <PopoverDisclosure
        store={popover}
        className={styles.iconButton}
        aria-label="ページアイコンを変更"
        disabled={readOnly}
      >
        {item.icon}
      </PopoverDisclosure>
      {!readOnly && (
        <Popover
          store={popover}
          aria-label="ページアイコンを選択"
          className={styles.iconPopover}
          portal={false}
          fixed
          gutter={4}
          unmountOnHide
        >
          <Suspense fallback="読み込み中…">
            <EmojiPicker onPick={changeIcon} maxLength={16}>
              <Button label="既定のアイコンに戻す" size="sm" onClick={resetIcon} />
            </EmojiPicker>
          </Suspense>
        </Popover>
      )}
    </>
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
            : "ページを作成して内容を追加できます。"}
      </p>
      {!readOnly && (
        <>
          <Button
            label="ページを作成"
            variant="primary"
            icon={<Icon name="plus" />}
            onClick={createPage}
          />
          {!missing && <PageTemplateStarter align="center" onSelect={createStandardTemplatePage} />}
        </>
      )}
    </div>
  );
}

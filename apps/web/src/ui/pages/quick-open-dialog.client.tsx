import {
  Combobox,
  ComboboxItem,
  ComboboxList,
  ComboboxProvider,
  Dialog as AriakitDialog,
  DialogDismiss,
  DialogHeading,
  FocusTrapRegion,
  useComboboxStore,
} from "@ariakit/react";
import {
  type ComponentProps,
  type KeyboardEvent as ReactKeyboardEvent,
  type RefObject,
  useEffect,
  useRef,
  useState,
} from "react";
import { buildQuickOpenResults, type QuickOpenEntry } from "@/ui/pages/quick-open-model";
import { type PanelFocus } from "@/ui/panel";
import { Icon } from "@/ui/primitives/icon";
import { IconButton } from "@/ui/primitives/icon-button.client";
import { type Item } from "@veylo/core";
import styles from "@/ui/pages/quick-open-dialog.module.css";

type QuickOpenDialogProps = {
  items: readonly Item[];
  uncachedIds?: ReadonlySet<string>;
  selectedId?: string | null;
  recentIds?: readonly string[];
  matchesSearch: (item: Item, search: string) => boolean;
  onSelect: (id: string) => void;
  close: () => void;
  finalFocus?: ComponentProps<typeof AriakitDialog>["finalFocus"];
};

const EMPTY_UNCACHED = new Set<string>();
const EMPTY_RECENT: readonly string[] = [];

function TitleHeading({ children, ...props }: ComponentProps<"h2">) {
  return (
    <h2 {...props} className={styles.title}>
      {children}
    </h2>
  );
}

function resolveFocusTarget(
  target: ComponentProps<typeof AriakitDialog>["finalFocus"],
): HTMLElement | null {
  if (!target) return null;
  return target instanceof HTMLElement ? target : target.current;
}

function isKeyboardComposing(event: KeyboardEvent | ReactKeyboardEvent): boolean {
  return "nativeEvent" in event ? event.nativeEvent.isComposing : event.isComposing;
}

function QuickOpenRow({
  entry,
  onClick,
}: {
  entry: QuickOpenEntry;
  onClick: ComponentProps<typeof ComboboxItem>["onClick"];
}) {
  return (
    <ComboboxItem
      value={entry.item.id}
      data-page-id={entry.item.id}
      hideOnClick={false}
      setValueOnClick={false}
      selectValueOnClick={false}
      className={styles.option}
      data-current={entry.current || undefined}
      onClick={onClick}
    >
      <span className={styles.optionMain}>
        <span className={styles.icon} aria-hidden="true">
          {entry.item.icon}
        </span>
        <span className={styles.itemTitle}>{entry.title}</span>
        {entry.item.favorite && (
          <span className={styles.favorite} aria-hidden="true">
            <Icon name="star" size={14} />
          </span>
        )}
        {entry.current && <span className={styles.badge}>現在</span>}
        {entry.uncached && <span className={styles.badge}>本文未取得</span>}
      </span>
      {entry.path && <span className={styles.path}>{entry.path}</span>}
    </ComboboxItem>
  );
}

function QuickOpenFooter({
  shownCount,
  totalMatches,
  uncachedCount,
}: {
  shownCount: number;
  totalMatches: number;
  uncachedCount: number;
}) {
  if (totalMatches <= shownCount && uncachedCount === 0) return null;
  return (
    <div className={styles.footer}>
      {totalMatches > shownCount && (
        <span>
          上位 {shownCount} 件を表示（全 {totalMatches} 件）
        </span>
      )}
      {uncachedCount > 0 && (
        <span>未取得のページ本文（{uncachedCount}件）はタイトルとタグのみ検索対象です</span>
      )}
    </div>
  );
}

function emptyMessage({
  composing,
  entryCount,
  itemCount,
  query,
}: {
  composing: boolean;
  entryCount: number;
  itemCount: number;
  query: string;
}): string {
  if (composing || entryCount > 0) return "";
  return itemCount === 0 && !query.trim() ? "ページがありません" : "該当するページが見つかりません";
}

function useQuickOpenDialogModel({
  items,
  uncachedIds,
  selectedId,
  recentIds,
  matchesSearch,
  onSelect,
  finalFocus,
}: Omit<QuickOpenDialogProps, "close">) {
  const [query, setQuery] = useState("");
  const [composing, setComposing] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const navigatedRef = useRef(false);
  const finalFocusRef = useRef(finalFocus);
  useEffect(() => {
    finalFocusRef.current = finalFocus;
  }, [finalFocus]);
  const [dialogFinalFocus] = useState<PanelFocus>(() => ({
    get current() {
      if (navigatedRef.current) {
        return (
          document.querySelector<HTMLElement>("[data-editor-title]") ??
          resolveFocusTarget(finalFocusRef.current)
        );
      }
      return resolveFocusTarget(finalFocusRef.current);
    },
  }));
  const combobox = useComboboxStore({ open: true, setInputValue: setQuery });
  const results = buildQuickOpenResults({
    items,
    uncachedIds: uncachedIds ?? EMPTY_UNCACHED,
    selectedId: selectedId ?? null,
    recentIds: recentIds ?? EMPTY_RECENT,
    query,
    matchesSearch,
  });

  const handleRowClick: ComponentProps<typeof ComboboxItem>["onClick"] = (event) => {
    if (composing) return;
    const id = event.currentTarget.dataset.pageId;
    if (!id) return;
    navigatedRef.current = true;
    onSelect(id);
  };
  const clearQuery = () => {
    combobox.setInputValue("");
    inputRef.current?.focus();
  };
  const startComposition = () => setComposing(true);
  const endComposition = () => setComposing(false);
  const handleInputKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (!composing && !event.nativeEvent.isComposing) return;
    if (event.key === "Enter" || event.key === "Escape") {
      event.stopPropagation();
    }
  };
  const canHideOnEscape = (event: KeyboardEvent | ReactKeyboardEvent) =>
    !composing && !isKeyboardComposing(event);

  return {
    inputRef,
    dialogFinalFocus,
    combobox,
    state: {
      query,
      composing,
      results,
      handleRowClick,
      clearQuery,
      startComposition,
      endComposition,
      handleInputKeyDown,
      canHideOnEscape,
    },
  };
}

function QuickOpenSearchArea({
  inputRef,
  combobox,
  query,
  entries,
  empty,
  handleRowClick,
  clearQuery,
  startComposition,
  endComposition,
  handleInputKeyDown,
}: {
  inputRef: RefObject<HTMLInputElement | null>;
  combobox: ReturnType<typeof useComboboxStore>;
  query: string;
  entries: readonly QuickOpenEntry[];
  empty: string;
  handleRowClick: ComponentProps<typeof ComboboxItem>["onClick"];
  clearQuery: () => void;
  startComposition: () => void;
  endComposition: () => void;
  handleInputKeyDown: (event: ReactKeyboardEvent<HTMLInputElement>) => void;
}) {
  return (
    <ComboboxProvider store={combobox}>
      <div className={styles.searchBar}>
        <Icon name="search" size={14} />
        <Combobox
          ref={inputRef}
          aria-label="移動先のページを検索"
          placeholder="タイトル・タグ・本文で検索…"
          autoSelect="always"
          className={styles.searchInput}
          onCompositionStart={startComposition}
          onCompositionEnd={endComposition}
          onBlur={endComposition}
          onKeyDown={handleInputKeyDown}
        />
        {query && (
          <button
            type="button"
            className={styles.searchClear}
            aria-label="検索をクリア"
            onClick={clearQuery}
          >
            <Icon name="close" size={14} />
          </button>
        )}
      </div>
      <ComboboxList aria-label="移動先のページ" className={styles.list}>
        {entries.map((entry) => (
          <QuickOpenRow key={entry.item.id} entry={entry} onClick={handleRowClick} />
        ))}
      </ComboboxList>
      <output className={styles.empty} aria-label="検索結果">
        {empty}
      </output>
    </ComboboxProvider>
  );
}

export function QuickOpenDialog({
  items,
  uncachedIds,
  selectedId,
  recentIds,
  matchesSearch,
  onSelect,
  close,
  finalFocus,
}: QuickOpenDialogProps) {
  const { inputRef, dialogFinalFocus, combobox, state } = useQuickOpenDialogModel({
    items,
    uncachedIds,
    selectedId,
    recentIds,
    matchesSearch,
    onSelect,
    finalFocus,
  });
  const empty = emptyMessage({
    composing: state.composing,
    entryCount: state.results.entries.length,
    itemCount: items.length,
    query: state.query,
  });

  return (
    <AriakitDialog
      open
      modal
      aria-modal="true"
      portal={false}
      initialFocus={inputRef}
      finalFocus={dialogFinalFocus}
      onClose={close}
      hideOnEscape={state.canHideOnEscape}
      backdrop={<div className={styles.backdrop} />}
      className={styles.dialog}
    >
      <FocusTrapRegion enabled className={styles.content}>
        <div className={styles.heading}>
          <DialogHeading render={<TitleHeading />}>ページへ移動</DialogHeading>
          <DialogDismiss render={<IconButton name="close" size="row" label="閉じる" />} />
        </div>
        <QuickOpenSearchArea
          inputRef={inputRef}
          combobox={combobox}
          query={state.query}
          entries={state.results.entries}
          empty={empty}
          handleRowClick={state.handleRowClick}
          clearQuery={state.clearQuery}
          startComposition={state.startComposition}
          endComposition={state.endComposition}
          handleInputKeyDown={state.handleInputKeyDown}
        />
        <QuickOpenFooter
          shownCount={state.results.entries.length}
          totalMatches={state.results.totalMatches}
          uncachedCount={state.results.uncachedCount}
        />
      </FocusTrapRegion>
    </AriakitDialog>
  );
}

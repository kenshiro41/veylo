import {
  Combobox,
  ComboboxGroup,
  ComboboxGroupLabel,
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
import {
  type QuickOpenCommand,
  type QuickOpenCommandId,
  type QuickOpenQueryMode,
} from "@/ui/pages/quick-open-commands";
import { buildQuickOpenResults, type QuickOpenEntry } from "@/ui/pages/quick-open-model";
import { type PanelFocus } from "@/ui/panel";
import { Icon } from "@/ui/primitives/icon";
import { IconButton } from "@/ui/primitives/icon-button.client";
import { type Item } from "@veylo/core";
import { PageFilters } from "./page-filters.client";
import styles from "@/ui/pages/quick-open-dialog.module.css";

export type QuickOpenFocusBehavior = "restore" | "editor" | "none";

type QuickOpenDialogProps = {
  items: readonly Item[];
  uncachedIds?: ReadonlySet<string>;
  selectedId?: string | null;
  recentIds?: readonly string[];
  commands?: readonly QuickOpenCommand[];
  updatedAt?: (id: string) => number | undefined;
  matchesSearch: (item: Item, search: string) => boolean;
  onSelect: (id: string) => void;
  onExecuteCommand?: (id: QuickOpenCommandId) => QuickOpenFocusBehavior | void;
  close: () => void;
  finalFocus?: ComponentProps<typeof AriakitDialog>["finalFocus"];
};

const EMPTY_UNCACHED = new Set<string>();
const EMPTY_RECENT: readonly string[] = [];
const EMPTY_COMMANDS: readonly QuickOpenCommand[] = [];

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

function QuickOpenCommandRow({
  command,
  onClick,
}: {
  command: QuickOpenCommand;
  onClick: ComponentProps<typeof ComboboxItem>["onClick"];
}) {
  return (
    <ComboboxItem
      value={`command:${command.id}`}
      data-command-id={command.id}
      hideOnClick={false}
      setValueOnClick={false}
      selectValueOnClick={false}
      className={styles.option}
      onClick={onClick}
    >
      <span className={styles.optionMain}>
        <span className={styles.commandIcon} aria-hidden="true">
          <Icon name={command.icon} size={16} />
        </span>
        <span className={styles.itemTitle}>{command.label}</span>
      </span>
    </ComboboxItem>
  );
}

function QuickOpenResultsList({
  entries,
  commands,
  handleRowClick,
}: {
  entries: readonly QuickOpenEntry[];
  commands: readonly QuickOpenCommand[];
  handleRowClick: ComponentProps<typeof ComboboxItem>["onClick"];
}) {
  if (!commands.length) {
    return entries.map((entry) => (
      <QuickOpenRow key={entry.item.id} entry={entry} onClick={handleRowClick} />
    ));
  }
  return (
    <>
      {entries.length > 0 && (
        <ComboboxGroup className={styles.group}>
          <ComboboxGroupLabel className={styles.groupLabel}>ページ</ComboboxGroupLabel>
          {entries.map((entry) => (
            <QuickOpenRow key={entry.item.id} entry={entry} onClick={handleRowClick} />
          ))}
        </ComboboxGroup>
      )}
      <ComboboxGroup className={styles.group}>
        <ComboboxGroupLabel className={styles.groupLabel}>コマンド</ComboboxGroupLabel>
        {commands.map((command) => (
          <QuickOpenCommandRow key={command.id} command={command} onClick={handleRowClick} />
        ))}
      </ComboboxGroup>
    </>
  );
}

function QuickOpenFooter({
  mode,
  shownCount,
  totalMatches,
  uncachedCount,
}: {
  mode: QuickOpenQueryMode;
  shownCount: number;
  totalMatches: number;
  uncachedCount: number;
}) {
  if (mode === "commands" || (totalMatches <= shownCount && uncachedCount === 0)) return null;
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

function emptyMessage(input: {
  composing: boolean;
  mode: QuickOpenQueryMode;
  entryCount: number;
  commandCount: number;
  availableCommandCount: number;
  itemCount: number;
  query: string;
}): string {
  if (input.composing || input.entryCount > 0 || input.commandCount > 0) return "";
  if (input.mode === "commands") {
    return input.availableCommandCount === 0
      ? "実行できるコマンドがありません"
      : "該当するコマンドが見つかりません";
  }
  return input.itemCount === 0 && !input.query.trim()
    ? "ページがありません"
    : "該当するページが見つかりません";
}

function useQuickOpenFocus(finalFocus: ComponentProps<typeof AriakitDialog>["finalFocus"]) {
  const focusBehaviorRef = useRef<QuickOpenFocusBehavior>("restore");
  const finalFocusRef = useRef(finalFocus);
  useEffect(() => {
    finalFocusRef.current = finalFocus;
  }, [finalFocus]);
  const [dialogFinalFocus] = useState<PanelFocus>(() => ({
    get current() {
      if (focusBehaviorRef.current === "none") return null;
      if (focusBehaviorRef.current === "editor") {
        return (
          document.querySelector<HTMLElement>("[data-editor-title]") ??
          resolveFocusTarget(finalFocusRef.current)
        );
      }
      return resolveFocusTarget(finalFocusRef.current);
    },
  }));
  return { focusBehaviorRef, dialogFinalFocus };
}

function useQuickOpenDialogModel(props: Omit<QuickOpenDialogProps, "close">) {
  const availableCommands = props.commands ?? EMPTY_COMMANDS;
  const [query, setQuery] = useState("");
  const [composing, setComposing] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const { focusBehaviorRef, dialogFinalFocus } = useQuickOpenFocus(props.finalFocus);
  const combobox = useComboboxStore({ open: true, setInputValue: setQuery });
  const results = buildQuickOpenResults({
    items: props.items,
    uncachedIds: props.uncachedIds ?? EMPTY_UNCACHED,
    selectedId: props.selectedId ?? null,
    recentIds: props.recentIds ?? EMPTY_RECENT,
    commands: availableCommands,
    query,
    updatedAt: props.updatedAt,
    matchesSearch: props.matchesSearch,
  });

  const handleRowClick: ComponentProps<typeof ComboboxItem>["onClick"] = (event) => {
    if (composing) return;
    const pageId = event.currentTarget.dataset.pageId;
    if (pageId) {
      focusBehaviorRef.current = "editor";
      props.onSelect(pageId);
      return;
    }
    const commandId = event.currentTarget.dataset.commandId;
    const command = commandId
      ? availableCommands.find((candidate) => candidate.id === commandId)
      : undefined;
    if (!command) return;
    focusBehaviorRef.current = props.onExecuteCommand?.(command.id) ?? "restore";
  };
  const clearQuery = () => {
    combobox.setInputValue("");
    inputRef.current?.focus();
  };
  const startComposition = () => setComposing(true);
  const endComposition = () => setComposing(false);
  const handleInputKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (!composing && !event.nativeEvent.isComposing) return;
    if (event.key === "Enter" || event.key === "Escape") event.stopPropagation();
  };
  const canHideOnEscape = (event: KeyboardEvent | ReactKeyboardEvent) =>
    !composing && !isKeyboardComposing(event);

  return {
    inputRef,
    dialogFinalFocus,
    combobox,
    availableCommandCount: availableCommands.length,
    query,
    composing,
    results,
    handleRowClick,
    clearQuery,
    startComposition,
    endComposition,
    handleInputKeyDown,
    canHideOnEscape,
  };
}

function QuickOpenSearchArea(props: {
  items: readonly Item[];
  commandsOnly: boolean;
  inputRef: RefObject<HTMLInputElement | null>;
  combobox: ReturnType<typeof useComboboxStore>;
  query: string;
  entries: readonly QuickOpenEntry[];
  commands: readonly QuickOpenCommand[];
  empty: string;
  handleRowClick: ComponentProps<typeof ComboboxItem>["onClick"];
  clearQuery: () => void;
  startComposition: () => void;
  endComposition: () => void;
  handleInputKeyDown: (event: ReactKeyboardEvent<HTMLInputElement>) => void;
}) {
  return (
    <ComboboxProvider store={props.combobox}>
      <PageFilters
        items={props.items}
        disabled={props.commandsOnly}
        query={props.query}
        setQuery={props.combobox.setInputValue}
      >
        <div className={styles.searchBar}>
          <Icon name="search" size={14} />
          <Combobox
            ref={props.inputRef}
            aria-label="移動先のページを検索"
            placeholder="検索（> でコマンド）"
            autoSelect="always"
            className={styles.searchInput}
            onCompositionStart={props.startComposition}
            onCompositionEnd={props.endComposition}
            onBlur={props.endComposition}
            onKeyDown={props.handleInputKeyDown}
          />
          {props.query && (
            <button
              type="button"
              className={styles.searchClear}
              aria-label="検索をクリア"
              onClick={props.clearQuery}
            >
              <Icon name="close" size={14} />
            </button>
          )}
        </div>
      </PageFilters>
      <ComboboxList aria-label="移動先のページ" className={styles.list}>
        <QuickOpenResultsList
          entries={props.entries}
          commands={props.commands}
          handleRowClick={props.handleRowClick}
        />
      </ComboboxList>
      <output className={styles.empty} aria-label="検索結果">
        {props.empty}
      </output>
    </ComboboxProvider>
  );
}

export function QuickOpenDialog(props: QuickOpenDialogProps) {
  const model = useQuickOpenDialogModel(props);
  const empty = emptyMessage({
    composing: model.composing,
    mode: model.results.mode,
    entryCount: model.results.entries.length,
    commandCount: model.results.commands.length,
    availableCommandCount: model.availableCommandCount,
    itemCount: props.items.length,
    query: model.query,
  });

  return (
    <AriakitDialog
      open
      modal
      aria-modal="true"
      portal={false}
      initialFocus={model.inputRef}
      finalFocus={model.dialogFinalFocus}
      onClose={props.close}
      hideOnEscape={model.canHideOnEscape}
      backdrop={<div className={styles.backdrop} />}
      className={styles.dialog}
    >
      <FocusTrapRegion enabled className={styles.content}>
        <div className={styles.heading}>
          <DialogHeading render={<TitleHeading />}>ページへ移動</DialogHeading>
          <DialogDismiss render={<IconButton name="close" size="row" label="閉じる" />} />
        </div>
        <QuickOpenSearchArea
          items={props.items}
          commandsOnly={model.results.mode === "commands"}
          inputRef={model.inputRef}
          combobox={model.combobox}
          query={model.query}
          entries={model.results.entries}
          commands={model.results.commands}
          empty={empty}
          handleRowClick={model.handleRowClick}
          clearQuery={model.clearQuery}
          startComposition={model.startComposition}
          endComposition={model.endComposition}
          handleInputKeyDown={model.handleInputKeyDown}
        />
        <QuickOpenFooter
          mode={model.results.mode}
          shownCount={model.results.entries.length}
          totalMatches={model.results.totalMatches}
          uncachedCount={model.results.uncachedCount}
        />
      </FocusTrapRegion>
    </AriakitDialog>
  );
}

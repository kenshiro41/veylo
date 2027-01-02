import {
  Combobox,
  ComboboxItem,
  ComboboxList,
  ComboboxPopover,
  ComboboxProvider,
  ComboboxSelect,
  useComboboxStore,
} from "@ariakit/react";
import { type ComponentProps, type ReactNode, type RefObject, useState } from "react";
import { Icon } from "@/ui/primitives/icon";
import styles from "@/ui/primitives/select.module.css";

type Option = { value: string; label: string };
type SearchProps = {
  label: string;
  className: string;
  searchLabel: string;
  placeholder?: string;
  disabled?: boolean;
};
type SingleProps = SearchProps & {
  options: Option[];
  value: string;
  onChange: (value: string) => void;
  triggerVariant?: "default" | "ghost";
  triggerLeading?: ReactNode;
  triggerText?: string;
  triggerTrailing?: ReactNode;
  triggerRef?: RefObject<HTMLButtonElement | null>;
  title?: string;
  footer?: ReactNode;
};
type TagProps = SearchProps & {
  options: string[];
  value: string[];
  onChange: (values: string[]) => void;
  onCreate: (query: string) => void;
};

function matches(label: string, query: string) {
  return label.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase());
}

function SelectTrigger({
  role: _role,
  "aria-autocomplete": _autocomplete,
  ...props
}: ComponentProps<"button">) {
  return <button {...props} type="button" />;
}

function useSearchComposition() {
  const [composing, setComposing] = useState(false);
  const startComposition = () => setComposing(true);
  const endComposition = () => setComposing(false);
  return { composing, startComposition, endComposition };
}

function SelectResults({
  label,
  searchLabel,
  placeholder,
  empty,
  footer,
  children,
}: Pick<SearchProps, "label" | "searchLabel" | "placeholder"> & {
  empty: string;
  footer?: ReactNode;
  children: ReactNode;
}) {
  const { composing, startComposition, endComposition } = useSearchComposition();
  return (
    <ComboboxPopover
      aria-label={label}
      portal={false}
      fixed
      sameWidth
      gutter={4}
      unmountOnHide
      className={styles.popup}
    >
      <Combobox
        aria-label={searchLabel}
        placeholder={placeholder ?? searchLabel}
        className={styles.search}
        autoSelect
        onCompositionStart={startComposition}
        onCompositionEnd={endComposition}
        onBlur={endComposition}
      />
      <ComboboxList aria-label={label} className={styles.list}>
        {children}
      </ComboboxList>
      <output className={styles.empty} aria-label="検索結果">
        {composing ? "" : empty}
      </output>
      {footer}
    </ComboboxPopover>
  );
}

function useTagSelectModel({ options, value, onChange, onCreate }: TagProps) {
  const [query, setQuery] = useState("");
  const combobox = useComboboxStore({
    resetValueOnHide: true,
    setInputValue: setQuery,
    selectedValue: value,
    setSelectedValue: onChange,
  });
  const visible = options.filter((option) => matches(option, query));
  const create = Boolean(query.trim()) && !options.includes(query.trim());
  const handleCreate = () => {
    onCreate(query);
    combobox.setInputValue("");
  };
  return { combobox, query, visible, create, handleCreate };
}

export function SearchSelect({
  options,
  value,
  onChange,
  triggerVariant = "default",
  triggerLeading,
  triggerText,
  triggerTrailing,
  triggerRef,
  title,
  footer,
  ...props
}: SingleProps) {
  const [query, setQuery] = useState("");
  const combobox = useComboboxStore({
    resetValueOnHide: true,
    setInputValue: setQuery,
    selectedValue: value,
    setSelectedValue: onChange,
  });
  const visible = options.filter((option) => matches(option.label, query));
  const selectedLabel = options.find((option) => option.value === value)?.label ?? "";
  const triggerClass =
    triggerVariant === "ghost"
      ? `${styles.selectTrigger} ${styles.selectTriggerGhost}`
      : styles.selectTrigger;
  const ariaLabel = triggerText
    ? undefined
    : selectedLabel
      ? `${props.label} ${selectedLabel}`
      : props.label;
  return (
    <ComboboxProvider store={combobox}>
      <div className={props.className}>
        <ComboboxSelect
          ref={triggerRef}
          render={<SelectTrigger />}
          className={triggerClass}
          aria-label={ariaLabel}
          title={title}
          disabled={props.disabled}
        >
          {triggerLeading}
          <span className={styles.selectText}>{triggerText ?? selectedLabel}</span>
          {triggerTrailing}
          <span className={styles.selectChevron}>
            <Icon name="down" size={14} />
          </span>
        </ComboboxSelect>
        <SelectResults
          label={props.label}
          searchLabel={props.searchLabel}
          placeholder={props.placeholder}
          empty={visible.length ? "" : "結果が見つかりません"}
          footer={footer}
        >
          {visible.map((option) => (
            <ComboboxItem key={option.value} value={option.value} className={styles.option}>
              {option.label}
            </ComboboxItem>
          ))}
        </SelectResults>
      </div>
    </ComboboxProvider>
  );
}

export function TagSelect(props: TagProps) {
  const { combobox, query, visible, create, handleCreate } = useTagSelectModel(props);
  const selectedText = props.value.join(", ") || "未選択（選択・追加）";
  return (
    <ComboboxProvider store={combobox}>
      <div className={props.className}>
        <ComboboxSelect
          render={<SelectTrigger />}
          className={styles.selectTrigger}
          aria-label={`${props.label} ${selectedText}`}
          disabled={props.disabled}
        >
          <span className={styles.selectText}>{selectedText}</span>
          <span className={styles.selectChevron}>
            <Icon name="down" size={14} />
          </span>
        </ComboboxSelect>
        <SelectResults
          label={props.label}
          searchLabel={props.searchLabel}
          placeholder={props.placeholder}
          empty={visible.length || create ? "" : "該当するタグがありません"}
        >
          {visible.map((option) => (
            <ComboboxItem key={option} value={option} className={styles.option}>
              {option}
            </ComboboxItem>
          ))}
          {create && (
            <ComboboxItem
              value={query}
              selectValueOnClick={false}
              setValueOnClick={false}
              className={styles.option}
              onClick={handleCreate}
            >
              「{query}」を追加
            </ComboboxItem>
          )}
        </SelectResults>
      </div>
    </ComboboxProvider>
  );
}

import {
  Combobox,
  ComboboxItem,
  ComboboxList,
  ComboboxPopover,
  ComboboxProvider,
  ComboboxSelect,
  useComboboxStore,
} from "@ariakit/react";
import { type ComponentProps, useId, useState } from "react";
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

export function SearchSelect({ options, value, onChange, ...props }: SingleProps) {
  const [query, setQuery] = useState("");
  const combobox = useComboboxStore({
    resetValueOnHide: true,
    setInputValue: setQuery,
    selectedValue: value,
    setSelectedValue: onChange,
  });
  const visible = options.filter((option) => matches(option.label, query));
  const selectedLabel = options.find((option) => option.value === value)?.label ?? "";
  return (
    <ComboboxProvider store={combobox}>
      <div className={props.className}>
        <ComboboxSelect
          render={<SelectTrigger />}
          className={styles.selectTrigger}
          aria-label={`${props.label} ${selectedLabel}`}
          disabled={props.disabled}
        >
          <span className={styles.selectText}>{selectedLabel}</span>
          <Icon name="chevron" size={13} />
        </ComboboxSelect>
        <ComboboxPopover
          aria-label={props.label}
          portal={false}
          fixed
          sameWidth
          gutter={4}
          className={styles.popup}
        >
          <Combobox
            aria-label={props.searchLabel}
            placeholder={props.placeholder ?? props.searchLabel}
            className={styles.search}
            autoSelect
          />
          <ComboboxList>
            {visible.map((option) => (
              <ComboboxItem key={option.value} value={option.value} className={styles.option}>
                {option.label}
              </ComboboxItem>
            ))}
          </ComboboxList>
          {!visible.length && <div className={styles.empty}>結果が見つかりません</div>}
        </ComboboxPopover>
      </div>
    </ComboboxProvider>
  );
}

export function TagSelect(props: TagProps) {
  const { combobox, query, visible, create, handleCreate } = useTagSelectModel(props);
  const valueId = useId();
  const selectedText = props.value.join(", ") || "未選択（選択・追加）";
  return (
    <ComboboxProvider store={combobox}>
      <div className={props.className}>
        <ComboboxSelect
          render={<SelectTrigger />}
          className={styles.selectTrigger}
          aria-label={`${props.label} ${selectedText}`}
          aria-describedby={valueId}
          disabled={props.disabled}
        >
          <span id={valueId} className={styles.selectText}>
            {selectedText}
          </span>
          <Icon name="chevron" size={13} />
        </ComboboxSelect>
        <ComboboxPopover
          aria-label={props.label}
          portal={false}
          fixed
          sameWidth
          gutter={4}
          className={styles.popup}
        >
          <Combobox
            aria-label={props.searchLabel}
            placeholder={props.placeholder ?? props.searchLabel}
            className={styles.search}
            autoSelect
          />
          <ComboboxList>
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
          </ComboboxList>
          {!visible.length && !create && (
            <div className={styles.empty}>該当するタグがありません</div>
          )}
        </ComboboxPopover>
      </div>
    </ComboboxProvider>
  );
}

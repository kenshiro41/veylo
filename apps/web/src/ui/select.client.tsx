import {
  Combobox,
  ComboboxItem,
  ComboboxList,
  ComboboxProvider,
  Select,
  SelectItem,
  SelectPopover,
  SelectProvider,
  useComboboxStore,
  useSelectStore,
} from "@ariakit/react";
import { useId, useState } from "react";
import { Icon } from "@/ui/icon";
import styles from "@/ui/primitives.module.css";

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

export function SearchSelect({ options, value, onChange, ...props }: SingleProps) {
  const [query, setQuery] = useState("");
  const combobox = useComboboxStore({ resetValueOnHide: true, setValue: setQuery });
  const select = useSelectStore({ combobox, value, setValue: onChange });
  const visible = options.filter((option) => matches(option.label, query));
  const selectedLabel = options.find((option) => option.value === value)?.label ?? "";
  return (
    <ComboboxProvider store={combobox}>
      <SelectProvider store={select}>
        <div className={props.className}>
          <Select
            role="button"
            className={styles.selectTrigger}
            aria-label={`${props.label} ${selectedLabel}`}
            disabled={props.disabled}
          >
            <span className={styles.selectText}>{selectedLabel}</span>
            <Icon name="chevron" size={13} />
          </Select>
          <SelectPopover
            role="dialog"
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
                <SelectItem
                  role="option"
                  key={option.value}
                  value={option.value}
                  render={<ComboboxItem />}
                  className={styles.option}
                >
                  {option.label}
                </SelectItem>
              ))}
            </ComboboxList>
            {!visible.length && <div className={styles.empty}>該当する項目がありません</div>}
          </SelectPopover>
        </div>
      </SelectProvider>
    </ComboboxProvider>
  );
}

export function TagSelect({ options, value, onChange, onCreate, ...props }: TagProps) {
  const [query, setQuery] = useState("");
  const combobox = useComboboxStore({ resetValueOnHide: true, setValue: setQuery });
  const select = useSelectStore({ combobox, value, setValue: onChange });
  const valueId = useId();
  const visible = options.filter((option) => matches(option, query));
  const create = Boolean(query.trim()) && !options.includes(query.trim());
  const handleCreate = () => {
    onCreate(query);
    select.hide();
  };
  return (
    <ComboboxProvider store={combobox}>
      <SelectProvider store={select}>
        <div className={props.className}>
          <Select
            role="button"
            className={styles.selectTrigger}
            aria-label={props.label}
            aria-describedby={valueId}
            disabled={props.disabled}
          >
            <span id={valueId} className={styles.selectText}>
              {value.join("、") || "未選択（選択・追加）"}
            </span>
            <Icon name="chevron" size={13} />
          </Select>
          <SelectPopover
            role="dialog"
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
                <SelectItem
                  role="option"
                  key={option}
                  value={option}
                  render={<ComboboxItem />}
                  className={styles.option}
                >
                  {option}
                </SelectItem>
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
          </SelectPopover>
        </div>
      </SelectProvider>
    </ComboboxProvider>
  );
}

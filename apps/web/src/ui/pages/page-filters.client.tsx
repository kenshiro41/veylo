import { type ReactNode, useState } from "react";
import {
  formatPageQuery,
  parsePageQuery,
  type PageQueryFilter,
} from "@/application/pages/page-query";
import { sortedTags } from "@/ui/hooks/use-vault-selector";
import { Button } from "@/ui/primitives/button.client";
import { type Item } from "@veylo/core";
import styles from "./page-filters.module.css";

const toggles = [
  ["is", "favorite", "お気に入り"],
  ["is", "locked", "ロック中"],
  ["has", "attachment", "添付あり"],
  ["no", "attachment", "添付なし"],
  ["has", "image", "画像"],
  ["has", "code", "コード"],
  ["has", "table", "テーブル"],
  ["has", "checklist", "チェックリスト"],
  ["has", "math", "数式"],
  ["has", "file", "ファイル"],
] as const;

function sameFilter(a: PageQueryFilter, b: PageQueryFilter): boolean {
  return a.key === b.key && a.value === b.value && a.arg === b.arg;
}

function parameterizedFilterLabel(filter: { key: string; value: string; arg: string }): string {
  const name =
    filter.value === "image" ? "画像" : filter.value === "code" ? "コード" : filter.value;
  return `${filter.key === "no" ? `${name}なし` : name}:${filter.arg}`;
}

function useFilterControls(query: string, setQuery: (value: string) => void) {
  const [open, setOpen] = useState(false);
  const expand = () => setOpen(!open);
  const { search, filters } = parsePageQuery(query);
  const change = (key: string, value: string) => {
    const next = filters.filter((filter) => {
      if (key === "is" || key === "tag") {
        return filter.key !== key || filter.value !== value || filter.arg !== undefined;
      }
      if (key === "has" || key === "no") {
        return !(
          (filter.key === "has" || filter.key === "no") &&
          filter.value === value &&
          filter.arg === undefined
        );
      }
      return filter.key !== key;
    });
    if (value && !filters.some((filter) => sameFilter(filter, { key, value }))) {
      next.push({ key, value });
    }
    setQuery(formatPageQuery(search, next));
  };
  const removeFilter = (target: PageQueryFilter) => {
    setQuery(
      formatPageQuery(
        search,
        filters.filter((filter) => !sameFilter(filter, target)),
      ),
    );
  };
  const toggle = (key: string, value: string) => () => change(key, value);
  const update = (event: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) =>
    change(event.target.name, event.target.value);
  return { open, expand, filters, toggle, update, removeFilter };
}

function uniqueParameterizedFilters(
  filters: readonly PageQueryFilter[],
): Array<{ key: string; value: string; arg: string }> {
  const parameterized: Array<{ key: string; value: string; arg: string }> = [];
  for (const filter of filters) {
    if (filter.arg === undefined) continue;
    if (parameterized.some((existing) => sameFilter(existing, filter))) continue;
    parameterized.push({ key: filter.key, value: filter.value, arg: filter.arg });
  }
  return parameterized;
}

function FilterPanel({
  filters,
  items,
  toggle,
  update,
  removeFilter,
}: {
  filters: readonly PageQueryFilter[];
  items?: readonly Item[];
  toggle: (key: string, value: string) => () => void;
  update: (event: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) => void;
  removeFilter: (target: PageQueryFilter) => void;
}) {
  const tags = filters.filter((f) => f.key === "tag").map((f) => f.value);
  const parameterized = uniqueParameterizedFilters(filters);
  const remove = (target: PageQueryFilter) => () => removeFilter(target);
  return (
    <fieldset className={styles.filters} aria-label="ページの絞り込み">
      {toggles.map(([key, value, label]) => (
        <Button
          key={label}
          size="sm"
          label={label}
          aria-pressed={filters.some(
            (f) => f.key === key && f.value === value && f.arg === undefined,
          )}
          onClick={toggle(key, value)}
        />
      ))}
      {items && (
        <select aria-label="タグを追加" value="" name="tag" onChange={update}>
          <option value="" disabled>
            タグを追加
          </option>
          {sortedTags(items)
            .filter((tag) => !tags.includes(tag))
            .map((tag) => (
              <option key={tag}>{tag}</option>
            ))}
        </select>
      )}
      {Array.from(new Set(tags)).map((tag) => (
        <Button
          key={tag}
          size="sm"
          label={"#" + tag + " ×"}
          aria-label={"#" + tag + " を解除"}
          onClick={toggle("tag", tag)}
        />
      ))}
      {parameterized.map((filter) => {
        const label = parameterizedFilterLabel(filter);
        return (
          <Button
            key={`${filter.key}:${filter.value}:${filter.arg}`}
            size="sm"
            label={label + " ×"}
            aria-label={label + " を解除"}
            onClick={remove(filter)}
          />
        );
      })}
      {["from", "to"].map((key) => (
        <label key={key}>
          {key === "from" ? "更新日（開始）" : "更新日（終了）"}
          <input
            type="date"
            value={filters.find((f) => f.key === key)?.value ?? ""}
            name={key}
            onChange={update}
          />
        </label>
      ))}
    </fieldset>
  );
}

export function PageFilters({
  query,
  setQuery,
  items,
  children,
  disabled,
}: {
  query: string;
  setQuery: (value: string) => void;
  items?: readonly Item[];
  children: ReactNode;
  disabled?: boolean;
}) {
  const { open, expand, filters, toggle, update, removeFilter } = useFilterControls(
    query,
    setQuery,
  );
  return (
    <>
      <div className={styles.row}>
        {children}
        {!disabled && <Button size="sm" label="絞り込み" aria-expanded={open} onClick={expand} />}
      </div>
      {open && !disabled && (
        <FilterPanel
          filters={filters}
          items={items}
          toggle={toggle}
          update={update}
          removeFilter={removeFilter}
        />
      )}
    </>
  );
}

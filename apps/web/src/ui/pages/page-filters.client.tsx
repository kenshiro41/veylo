import { type ReactNode, useState } from "react";
import { parsePageQuery } from "@/application/pages/page-query";
import { sortedTags } from "@/ui/hooks/use-vault-selector";
import { Button } from "@/ui/primitives/button.client";
import { type Item } from "@veylo/core";
import styles from "./page-filters.module.css";

const toggles = [
  ["is", "favorite", "お気に入り"],
  ["is", "locked", "ロック中"],
  ["has", "attachment", "添付あり"],
  ["no", "attachment", "添付なし"],
] as const;

function useFilterControls(query: string, setQuery: (value: string) => void) {
  const [open, setOpen] = useState(false);
  const expand = () => setOpen(!open);
  const { search, filters } = parsePageQuery(query);
  const change = (key: string, value: string) => {
    const next = filters.filter((f) => {
      if (key === "is" || key === "tag") return f.key !== key || f.value !== value;
      if (key === "has" || key === "no") return f.key !== "has" && f.key !== "no";
      return f.key !== key;
    });
    if (value && !filters.some((f) => f.key === key && f.value === value)) {
      next.push({ key, value });
    }
    const tokens = next.map(
      (f) =>
        f.key +
        ":" +
        (f.key === "tag" && /[\s"\\]/u.test(f.value) ? JSON.stringify(f.value) : f.value),
    );
    setQuery([search, ...tokens].filter(Boolean).join(" "));
  };
  const toggle = (key: string, value: string) => () => change(key, value);
  const update = (event: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) =>
    change(event.target.name, event.target.value);
  return { open, expand, filters, toggle, update };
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
  const { open, expand, filters, toggle, update } = useFilterControls(query, setQuery);
  const tags = filters.filter((f) => f.key === "tag").map((f) => f.value);
  return (
    <>
      <div className={styles.row}>
        {children}
        {!disabled && <Button size="sm" label="絞り込み" aria-expanded={open} onClick={expand} />}
      </div>
      {open && !disabled && (
        <fieldset className={styles.filters} aria-label="ページの絞り込み">
          {toggles.map(([key, value, label]) => (
            <Button
              key={label}
              size="sm"
              label={label}
              aria-pressed={filters.some((f) => f.key === key && f.value === value)}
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
      )}
    </>
  );
}

import { type ChangeEvent, useState } from "react";
import { isWorkspaceReadOnly, updateTag, useVault } from "@/application/vault.client";
import { useAsyncAction } from "@/ui/hooks/use-async-action";
import { type PanelFocus } from "@/ui/panel";
import { Button } from "@/ui/primitives/button.client";
import { Field } from "@/ui/primitives/field.client";
import { Notice } from "@/ui/primitives/notice.client";
import { Modal } from "@/ui/vault-dialog.client";
import sidebar from "@/ui/pages/sidebar.module.css";
import styles from "@/ui/primitives/surface.module.css";

function TagEditor({
  source,
  count,
  tags,
  busy,
  cancel,
  apply,
}: {
  source: string;
  count: number;
  tags: Map<string, number>;
  busy: boolean;
  cancel: () => void;
  apply: (name: string | null) => void;
}) {
  const { value, name, deleting, readOnly, change, rename, remove } = useTagEditor(source, apply);
  return (
    <>
      <h3>
        #{source}（{count}ページ）
      </h3>
      {readOnly ? (
        <Notice>閲覧のみのため、{count}ページをスキップします。</Notice>
      ) : deleting ? (
        <Notice>対象ページからこのタグを削除します。ページは残ります。</Notice>
      ) : (
        <Field label="新しいタグ名">
          <input value={value} disabled={busy} maxLength={40} onChange={change} />
        </Field>
      )}
      <div className={styles.actions}>
        {!readOnly && !deleting && (
          <Button
            label={name !== source && tags.has(name) ? "統合" : "名前を変更"}
            variant="primary"
            disabled={busy || !name || name === source || name.includes(",")}
            onClick={rename}
          />
        )}
        {!readOnly && (
          <Button
            variant="destructive"
            label={deleting ? "削除を確定" : "削除"}
            disabled={busy}
            onClick={remove}
          />
        )}
        <Button label="戻る" disabled={busy} onClick={cancel} />
      </div>
    </>
  );
}

export function TagDialog({ close, finalFocus }: { close: () => void; finalFocus?: PanelFocus }) {
  const { source, busy, message, counts, back, apply, select } = useTagDialog();
  return (
    <Modal title="タグを管理" close={close} finalFocus={finalFocus} dismissible={!busy}>
      {source !== null ? (
        <TagEditor
          source={source}
          count={counts.get(source) ?? 0}
          tags={counts}
          busy={busy}
          cancel={back}
          apply={apply}
        />
      ) : (
        <>
          {message && <Notice variant="success">{message}</Notice>}
          {!counts.size && <Notice>タグはありません</Notice>}
          {Array.from(counts.keys())
            .toSorted()
            .map((tag) => (
              <button type="button" key={tag} className={sidebar.tagRow} onClick={select(tag)}>
                <span>#{tag}</span>
                <small>{counts.get(tag)}ページ</small>
              </button>
            ))}
        </>
      )}
    </Modal>
  );
}

function useTagEditor(source: string, apply: (name: string | null) => void) {
  const [value, setValue] = useState(source);
  const [deleting, setDeleting] = useState(false);
  const name = value.trim();
  const readOnly = useVault(isWorkspaceReadOnly);
  const change = (event: ChangeEvent<HTMLInputElement>) => setValue(event.target.value);
  const rename = () => apply(name);
  const remove = () => (deleting ? apply(null) : setDeleting(true));
  return { value, name, deleting, readOnly, change, rename, remove };
}

function useTagDialog() {
  const [source, setSource] = useState<string | null>(null);
  const { busy, perform, message } = useAsyncAction();
  const items = useVault((state) => state.items);
  const counts = new Map<string, number>();
  for (const page of items) {
    for (const tag of new Set(page.tags)) counts.set(tag, (counts.get(tag) ?? 0) + 1);
  }
  const back = () => setSource(null);
  const apply = (name: string | null) => {
    if (source === null) return;
    return perform(
      () => updateTag(source, name),
      ({ updated, skipped }) =>
        `${updated}ページを更新しました。${skipped ? `ロック中または閲覧のみの${skipped}ページをスキップしました。` : ""}`,
      back,
    );
  };
  const select = (tag: string) => () => setSource(tag);
  return { source, busy, message, counts, back, apply, select };
}

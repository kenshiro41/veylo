import { type MouseEventHandler, useEffect, useState } from "react";
import { isWorkspaceReadOnly, listTrash, restoreTrash, useVault } from "@/application/vault.client";
import { useAsyncAction } from "@/ui/hooks/use-async-action";
import { type PanelFocus } from "@/ui/panel";
import { Button } from "@/ui/primitives/button.client";
import { Modal } from "@/ui/vault-dialog.client";
import styles from "@/ui/pages/trash-dialog.module.css";
import surface from "@/ui/primitives/surface.module.css";

type Entry = Awaited<ReturnType<typeof listTrash>>[number];
const date = new Intl.DateTimeFormat("ja-JP", { dateStyle: "medium", timeStyle: "short" });

function useTrashModel() {
  const readOnly = useVault(isWorkspaceReadOnly);
  const [entries, setEntries] = useState<Entry[]>();
  const [failed, setFailed] = useState(false);
  const [target, setTarget] = useState<Entry>();
  const { busy, perform } = useAsyncAction();
  useEffect(() => {
    let active = true;
    listTrash()
      .then((result) => {
        if (active) setEntries(result);
        return;
      })
      .catch(() => {
        if (active) setFailed(true);
      });
    return () => {
      active = false;
    };
  }, []);
  const choose: MouseEventHandler<HTMLButtonElement> = (event) =>
    setTarget(entries?.find((entry) => entry.id === event.currentTarget.value));
  const cancel = () => setTarget(undefined);
  const restore = () =>
    target &&
    perform(
      () => restoreTrash(target),
      "",
      () => {
        setEntries((current) => current?.filter((entry) => entry.id !== target.id));
        cancel();
      },
    );
  return { entries, failed, busy, readOnly, target, cancel, restore, choose };
}

export function TrashDialog({ close, finalFocus }: { close: () => void; finalFocus?: PanelFocus }) {
  const { entries, failed, busy, readOnly, target, cancel, restore, choose } = useTrashModel();
  return (
    <Modal
      title="ゴミ箱"
      close={target ? cancel : close}
      finalFocus={finalFocus}
      dismissible={!busy}
    >
      {target ? (
        <>
          <p>「{target.title || "無題"}」を復元しますか？</p>
          <p>元の親ページがない場合は最上位に復元します。移動した子ページはそのままです。</p>
          <div className={surface.actions}>
            <Button label="キャンセル" onClick={cancel} disabled={busy} />
            <Button
              label="復元する"
              onClick={restore}
              variant="primary"
              busy={busy}
              disabled={readOnly}
            />
          </div>
        </>
      ) : (
        <div data-testid="trash-view">
          {failed && (
            <p role="alert">ゴミ箱を読み込めませんでした。同期してから開き直してください。</p>
          )}
          {!failed && !entries && <output>読み込み中…</output>}
          {entries?.length === 0 && <output>ゴミ箱は空です</output>}
          {readOnly && <p>閲覧のみのワークスペースでは復元できません。</p>}
          <ul className={styles.list}>
            {entries?.map((entry) => (
              <TrashRow key={entry.id} entry={entry} choose={choose} readOnly={readOnly} />
            ))}
          </ul>
        </div>
      )}
    </Modal>
  );
}

function TrashRow({
  entry,
  choose,
  readOnly,
}: {
  entry: Entry;
  choose: MouseEventHandler<HTMLButtonElement>;
  readOnly: boolean;
}) {
  return (
    <li className={styles.row}>
      <div>
        {entry.title || "無題"}
        {entry.deletedAt !== undefined && (
          <time className={surface.sectionMeta} dateTime={new Date(entry.deletedAt).toISOString()}>
            {date.format(entry.deletedAt)}
          </time>
        )}
      </div>
      <Button label="復元" value={entry.id} onClick={choose} disabled={readOnly} />
    </li>
  );
}

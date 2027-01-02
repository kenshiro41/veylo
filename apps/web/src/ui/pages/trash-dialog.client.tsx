import { type MouseEventHandler, useEffect, useState } from "react";
import {
  isCloudAccount,
  isWorkspaceReadOnly,
  listTrash,
  purgeTrash,
  restoreTrash,
  useVault,
} from "@/application/vault.client";
import { formatDateTime } from "@/ui/format-date-time";
import { useAsyncAction } from "@/ui/hooks/use-async-action";
import { type PanelFocus } from "@/ui/panel";
import { Button } from "@/ui/primitives/button.client";
import { Notice } from "@/ui/primitives/notice.client";
import { Modal } from "@/ui/vault-dialog.client";
import styles from "@/ui/pages/page-list.module.css";
import surface from "@/ui/primitives/surface.module.css";

type Entry = Awaited<ReturnType<typeof listTrash>>[number];
type Target = { action: "restore" | "purge"; entries: Entry[] };

function useTrashModel() {
  const readOnly = useVault(isWorkspaceReadOnly);
  const canPurge = useVault(
    (state) =>
      !state.workspaceId ||
      state.workspaces.some(
        (workspace) => workspace.id === state.workspaceId && workspace.ownerId === state.accountId,
      ),
  );
  const [entries, setEntries] = useState<Entry[]>();
  const [failure, setFailure] = useState<"load" | "action">();
  const retry = () => setFailure(undefined);
  const [target, setTarget] = useState<Target>();
  const online = usePurgeAvailable();
  const { busy, perform } = useAsyncAction();
  useEffect(() => {
    if (entries || failure === "load") return;
    let active = true;
    listTrash()
      .then((result) => {
        if (active) setEntries(result);
        return;
      })
      .catch(() => {
        if (active) setFailure("load");
      });
    return () => {
      active = false;
    };
  }, [entries, failure]);
  const choose =
    (action: Target["action"]): MouseEventHandler<HTMLButtonElement> =>
    (event) => {
      const entry = entries?.find((item) => item.id === event.currentTarget.value);
      if (entry) setTarget({ action, entries: [entry] });
    };
  const choosePurgeAll = () => setTarget({ action: "purge", entries: entries ?? [] });
  const cancel = () => setTarget(undefined);
  const confirm = () =>
    target &&
    perform(
      async () => {
        if (target.action === "restore") await restoreTrash(target.entries[0]);
        else await purgeTrash(target.entries);
        return listTrash();
      },
      "",
      (result) => {
        setEntries(result);
        setFailure(undefined);
        cancel();
      },
      () => {
        cancel();
        setFailure("action");
        setEntries(undefined);
      },
    );
  return {
    entries,
    failure,
    retry,
    busy,
    readOnly,
    canPurge,
    online,
    target,
    cancel,
    confirm,
    choose,
    choosePurgeAll,
  };
}

export function TrashDialog({ close, finalFocus }: { close: () => void; finalFocus?: PanelFocus }) {
  const {
    entries,
    failure,
    retry,
    busy,
    readOnly,
    canPurge,
    online,
    target,
    cancel,
    confirm,
    choose,
    choosePurgeAll,
  } = useTrashModel();
  return (
    <Modal
      title="ゴミ箱"
      close={target ? cancel : close}
      finalFocus={finalFocus}
      dismissible={!busy}
    >
      {target ? (
        <Confirmation
          target={target}
          cancel={cancel}
          confirm={confirm}
          busy={busy}
          disabled={readOnly || (target.action === "purge" && (!online || !canPurge))}
        />
      ) : (
        <div data-testid="trash-view">
          {failure === "action" && <Notice variant="error">ゴミ箱の操作に失敗しました。</Notice>}
          {failure === "load" && (
            <>
              <Notice variant="error">ゴミ箱を読み込めません。</Notice>
              <Button label="再試行" onClick={retry} />
            </>
          )}
          {failure !== "load" && !entries && <output>読み込み中…</output>}
          {entries?.length === 0 && <output>ゴミ箱は空です</output>}
          {readOnly && <p>閲覧のみのワークスペースでは変更できません。</p>}
          {!online && (
            <p>
              オフラインでは完全削除できません。
              {!readOnly && entries?.length ? "復元は利用できます。" : "接続を確認してください。"}
            </p>
          )}
          {!canPurge && <p>完全削除はワークスペースの所有者だけが実行できます。</p>}
          {entries && entries.length > 0 && (
            <div className={surface.actions}>
              <Button
                label="ゴミ箱を空にする"
                onClick={choosePurgeAll}
                variant="destructive"
                disabled={readOnly || !online || !canPurge}
              />
            </div>
          )}
          <ul className={styles.list}>
            {entries?.map((entry) => (
              <TrashRow
                key={entry.id}
                entry={entry}
                choose={choose("restore")}
                choosePurge={choose("purge")}
                readOnly={readOnly}
                online={online}
                canPurge={canPurge}
              />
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
  choosePurge,
  readOnly,
  online,
  canPurge,
}: {
  entry: Entry;
  choose: MouseEventHandler<HTMLButtonElement>;
  choosePurge: MouseEventHandler<HTMLButtonElement>;
  readOnly: boolean;
  online: boolean;
  canPurge: boolean;
}) {
  return (
    <li className={styles.row}>
      <div>
        {entry.title || "無題"}
        {entry.deletedAt !== undefined && (
          <time className={surface.sectionMeta} dateTime={new Date(entry.deletedAt).toISOString()}>
            {formatDateTime(entry.deletedAt)}
          </time>
        )}
      </div>
      <div className={surface.actions}>
        <Button label="復元" value={entry.id} onClick={choose} disabled={readOnly} />
        <Button
          label="完全削除"
          value={entry.id}
          onClick={choosePurge}
          variant="destructive"
          disabled={readOnly || !online || !canPurge}
        />
      </div>
    </li>
  );
}

function Confirmation({
  target,
  cancel,
  confirm,
  busy,
  disabled,
}: {
  target: Target;
  cancel: () => void;
  confirm: () => void;
  busy: boolean;
  disabled: boolean;
}) {
  return (
    <>
      {target.action === "restore" ? (
        <>
          <p>「{target.entries[0]?.title || "無題"}」を復元しますか？</p>
          <p>元の親ページがない場合は最上位に復元します。移動した子ページはそのままです。</p>
        </>
      ) : (
        <>
          <p>
            {target.entries.length === 1
              ? `「${target.entries[0]?.title || "無題"}」`
              : `${target.entries.length}件のページ`}{" "}
            を完全に削除しますか？
          </p>
          <p>この操作は取り消せません。暗号化された同期履歴やバックアップは保持されます。</p>
        </>
      )}
      <div className={surface.actions}>
        <Button label="キャンセル" onClick={cancel} disabled={busy} />
        {target.action === "restore" ? (
          <Button
            label="復元する"
            onClick={confirm}
            variant="primary"
            busy={busy}
            disabled={disabled}
          />
        ) : (
          <Button
            label="完全に削除する"
            onClick={confirm}
            variant="destructive"
            busy={busy}
            disabled={disabled}
          />
        )}
      </div>
    </>
  );
}

function usePurgeAvailable() {
  const cloud = useVault(isCloudAccount);
  const [online, setOnline] = useState(() => navigator.onLine);
  useEffect(() => {
    const update = () => setOnline(navigator.onLine);
    window.addEventListener("online", update);
    window.addEventListener("offline", update);
    return () => {
      window.removeEventListener("online", update);
      window.removeEventListener("offline", update);
    };
  }, []);
  return !cloud || online;
}

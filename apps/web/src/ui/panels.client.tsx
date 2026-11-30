import { lazy, Suspense, useEffect, useRef, useState } from "react";
import {
  useVault,
  isWorkspaceReadOnly,
  history,
  conflicts,
  save,
  remove,
  resolve,
  report,
} from "@/application/vault.client";
import { useAsyncAction } from "@/ui/hooks/use-async-action";
import { type Panel, type PanelFocus } from "@/ui/panel";
import { Button } from "@/ui/primitives/button.client";
import { Notice } from "@/ui/primitives/notice.client";
import RestoreDialog from "@/ui/settings/restore.client";
import { RevocationRotationPanel } from "@/ui/settings/rotation-settings.client";
import SettingsPanel from "@/ui/settings/settings.client";
import { Modal } from "@/ui/vault-dialog.client";
import panelStyles from "@/ui/panels.module.css";
import styles from "@/ui/primitives/surface.module.css";
const NotionImportForm = lazy(() => import("@/ui/settings/notion-import.client"));
export default function Panels({
  panel,
  close,
  open,
  finalFocus,
}: {
  panel: Exclude<Panel, null>;
  close: () => void;
  open: (panel: Panel) => void;
  finalFocus?: PanelFocus;
}) {
  if (panel === "import")
    return (
      <Modal title="Notionからインポート" close={close} finalFocus={finalFocus}>
        <Suspense fallback={<p>読み込んでいます…</p>}>
          <NotionImportForm close={close} />
        </Suspense>
      </Modal>
    );
  if (panel === "restore") return <RestoreDialog close={close} finalFocus={finalFocus} />;
  if (panel === "rotation")
    return <RevocationRotationPanel close={close} open={open} finalFocus={finalFocus} />;
  if (panel === "delete") return <DeleteDialog close={close} />;
  if (panel === "history") return <PageHistory close={close} />;
  if (panel === "conflicts") return <ConflictsDialog close={close} />;
  return (
    <SettingsPanel
      initialSection={panel === "settings" ? "general" : panel}
      finalFocus={finalFocus}
      close={close}
      open={open}
    />
  );
}
function useDeleteDialogModel({ close }: { close: () => void }) {
  const item = useVault((state) => state.items.find((i) => i.id === state.selected));
  const { busy, perform } = useAsyncAction();
  const handleClick = () =>
    perform(
      async () => {
        if (item) await remove(item);
      },
      "",
      close,
    );
  return { close, busy, handleClick: handleClick };
}
function DeleteDialog({ close }: { close: () => void }) {
  const { busy, handleClick } = useDeleteDialogModel({ close });
  return (
    <Modal title="このページを削除しますか？" close={close}>
      <p>削除は端末間で同期されます。暗号化された変更履歴は保持されます。</p>
      <div className={styles.actions}>
        <Button label="キャンセル" onClick={close} />
        <Button label="削除する" variant="destructive" busy={busy} onClick={handleClick} />
      </div>
    </Modal>
  );
}
function usePageHistoryModel({ close }: { close: () => void }) {
  const selected = useVault((state) => state.selected);
  return { selected, close };
}
function PageHistory({ close }: { close: () => void }) {
  const { selected } = usePageHistoryModel({ close });
  return <HistoryDialog key={selected} itemId={selected} close={close} />;
}
type HistoryPageResult = Awaited<ReturnType<typeof history>>;
type HistoryState =
  | { status: "loading" }
  | {
      status: "ready";
      revisions: HistoryPageResult["items"];
      nextCursor: HistoryPageResult["nextCursor"];
      hasMore: boolean;
      loadingMore: boolean;
    }
  | { status: "error" };
function readyHistoryState(
  page: HistoryPageResult,
  previous: HistoryPageResult["items"] = [],
): HistoryState {
  return {
    status: "ready",
    revisions: [...previous, ...page.items],
    nextCursor: page.nextCursor,
    hasMore: page.hasMore,
    loadingMore: false,
  };
}
function useHistoryDialogModel({ itemId, close }: { itemId: string | null; close: () => void }) {
  const { perform } = useAsyncAction();
  const requestSeqRef = useRef(0);
  const [state, setState] = useState<HistoryState>(() =>
    itemId
      ? { status: "loading" }
      : readyHistoryState({ items: [], nextCursor: null, hasMore: false, reset: false }),
  );
  useEffect(() => {
    const seq = ++requestSeqRef.current;
    if (!itemId) return;
    history(itemId)
      .then((page) => {
        if (requestSeqRef.current === seq) setState(readyHistoryState(page));
        return;
      })
      .catch((error) => {
        if (requestSeqRef.current !== seq) return;
        setState({ status: "error" });
        report(error);
      });
    return () => {
      requestSeqRef.current += 1;
    };
  }, [itemId]);
  const loadMore = () => {
    if (
      !itemId ||
      state.status !== "ready" ||
      !state.hasMore ||
      !state.nextCursor ||
      state.loadingMore
    )
      return;
    const cursor = state.nextCursor;
    const seq = ++requestSeqRef.current;
    setState((current) =>
      current.status === "ready" ? { ...current, loadingMore: true } : current,
    );
    history(itemId, { cursor })
      .then((page) => {
        if (requestSeqRef.current === seq)
          setState((current) =>
            current.status === "ready"
              ? readyHistoryState(page, page.reset ? [] : current.revisions)
              : current,
          );
        return;
      })
      .catch((error) => {
        if (requestSeqRef.current !== seq) return;
        setState((current) =>
          current.status === "ready" ? { ...current, loadingMore: false } : current,
        );
        report(error);
      });
  };
  const rows =
    state.status === "ready"
      ? state.revisions.map((r) => ({
          r,
          handleClick2: () => perform(() => save(r.item), "", close),
        }))
      : [];
  return {
    close,
    status: state.status,
    perform,
    rows,
    hasMore: state.status === "ready" && state.hasMore,
    loadingMore: state.status === "ready" && state.loadingMore,
    loadMore,
  };
}
function HistoryDialog({ itemId, close }: { itemId: string | null; close: () => void }) {
  const { status, rows, hasMore, loadingMore, loadMore } = useHistoryDialogModel({ itemId, close });
  const readOnly = useVault(isWorkspaceReadOnly);
  return (
    <Modal title="変更履歴" close={close}>
      <p>暗号化して保存された、このページの過去のバージョンです。</p>
      <div className={panelStyles.historyList} data-testid="history-list">
        {rows.map(({ r, handleClick2 }) => (
          <div className={panelStyles.historyRow} key={r.id}>
            <div>
              <strong>{r.item.title}</strong>
              <small>{new Date(r.date).toLocaleString("ja-JP")}</small>
            </div>
            {!readOnly && <Button label="復元" size="sm" onClick={handleClick2} />}
          </div>
        ))}
        {status === "loading" && <p>履歴を読み込んでいます…</p>}
        {status === "error" && <Notice variant="error">履歴を読み込めませんでした。</Notice>}
        {status === "ready" && !rows.length && <p>変更履歴はまだありません。</p>}
        {hasMore && (
          <div className={styles.actions}>
            <Button label="さらに読み込む" size="sm" busy={loadingMore} onClick={loadMore} />
          </div>
        )}
      </div>
    </Modal>
  );
}
const conflictChoices = [
  { choice: "local", label: "この端末を残す" },
  { choice: "remote", label: "別の端末を残す" },
  { choice: "both", label: "両方を残す" },
] as const;
type ConflictsState =
  | { status: "loading" }
  | { status: "ready"; conflicts: Awaited<ReturnType<typeof conflicts>> }
  | { status: "error" };
function useConflictChoices(close: () => void) {
  const { perform } = useAsyncAction();
  const [state, setState] = useState<ConflictsState>({ status: "loading" });
  useEffect(() => {
    let active = true;
    conflicts()
      .then((rows) => {
        if (active) setState({ status: "ready", conflicts: rows });
        return;
      })
      .catch((error) => {
        if (active) {
          setState({ status: "error" });
          report(error);
        }
      });
    return () => {
      active = false;
    };
  }, []);
  const applyConflicts = (next: Awaited<ReturnType<typeof conflicts>>) => {
    if (!next.length) {
      close();
      return;
    }
    setState({ status: "ready", conflicts: next });
  };
  const rows =
    state.status === "ready"
      ? state.conflicts.map((conflict) => ({
          conflict,
          choices: conflictChoices.map(({ choice, label }) => ({
            choice,
            label,
            select: () =>
              perform(
                async () => {
                  await resolve(conflict.id, choice);
                  return conflicts();
                },
                "",
                applyConflicts,
              ),
          })),
        }))
      : [];
  return { status: state.status, rows };
}
function ConflictsDialog({ close }: { close: () => void }) {
  const { status, rows } = useConflictChoices(close);
  return (
    <Modal title="編集内容を確認" close={close}>
      <p>複数の端末で同じページが編集されました。残す内容を選択してください。</p>
      {status === "loading" && <p>競合を読み込んでいます…</p>}
      {status === "error" && <Notice variant="error">競合を読み込めませんでした。</Notice>}
      {status === "ready" && !rows.length && <p>未解決の競合はありません。</p>}
      {rows.map(({ conflict: c, choices }) => (
        <div className={panelStyles.conflictCard} key={c.id}>
          <h3>{c.localItem.title}</h3>
          <div className={panelStyles.conflictPreview}>
            <div className={panelStyles.conflictPane}>
              <strong>この端末</strong>
              <p>{c.localItem.title}</p>
              <pre>{JSON.stringify(c.localItem.blocks, null, 2).slice(0, 1000)}</pre>
            </div>
            <div className={panelStyles.conflictPane}>
              <strong>別の端末</strong>
              <p>{c.remoteItem.title}</p>
              <pre>{JSON.stringify(c.remoteItem.blocks, null, 2).slice(0, 1000)}</pre>
            </div>
          </div>
          <div className={styles.actions}>
            {choices.map(({ choice, label, select }) => (
              <Button key={choice} label={label} size="sm" onClick={select} />
            ))}
          </div>
        </div>
      ))}
    </Modal>
  );
}

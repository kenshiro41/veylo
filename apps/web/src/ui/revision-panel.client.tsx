import { useEffect, useRef, useState } from "react";
import {
  conflicts,
  history,
  isWorkspaceReadOnly,
  report,
  resolve,
  restoreRevision as restorePageRevision,
  useVault,
} from "@/application/vault.client";
import { useAsyncAction } from "@/ui/hooks/use-async-action";
import { PagePreview } from "@/ui/page-preview.client";
import { type PanelFocus } from "@/ui/panel";
import { Button } from "@/ui/primitives/button.client";
import { Notice } from "@/ui/primitives/notice.client";
import { Modal } from "@/ui/vault-dialog.client";
import panelStyles from "@/ui/panels.module.css";
import styles from "@/ui/primitives/surface.module.css";

function scopeOf(state: ReturnType<typeof useVault.getState>) {
  return JSON.stringify([state.accountId, state.workspaceId, state.selected]);
}

export default function RevisionPanel({
  panel,
  close,
  finalFocus,
}: {
  panel: "history" | "conflicts";
  close: () => void;
  finalFocus?: PanelFocus;
}) {
  const phase = useVault((state) => state.phase);
  const scope = useVault(scopeOf);
  const selected = useVault((state) => state.selected);
  if (phase !== "open") return null;
  return panel === "history" ? (
    <HistoryDialog key={scope} itemId={selected} close={close} finalFocus={finalFocus} />
  ) : (
    <ConflictsDialog key={scope} close={close} finalFocus={finalFocus} />
  );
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
function useHistoryPages(itemId: string | null) {
  const [selectedId, setSelectedId] = useState<string | null>(null);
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
        if (requestSeqRef.current !== seq) return;
        if (page.reset) setSelectedId(null);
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
  const revisions = state.status === "ready" ? state.revisions : [];
  const selected = revisions.find((revision) => revision.id === selectedId);
  const loadingMore = state.status === "ready" && state.loadingMore;
  return {
    status: state.status,
    rows: revisions.map((revision) => ({
      revision,
      select: () => setSelectedId(revision.id),
    })),
    selected,
    hasMore: state.status === "ready" && state.hasMore,
    loadingMore,
    loadMore,
  };
}

function useHistoryDialogModel({ itemId, close }: { itemId: string | null; close: () => void }) {
  const data = useHistoryPages(itemId);
  const { busy, perform } = useAsyncAction();
  const scope = useVault(scopeOf);
  const [restoreFailed, setRestoreFailed] = useState(false);
  const { selected, loadingMore } = data;
  const restoreRevision = () => {
    const current = useVault.getState();
    if (!selected || loadingMore || current.phase !== "open") return;
    if (scopeOf(current) !== scope || isWorkspaceReadOnly(current)) return;
    setRestoreFailed(false);
    return perform(
      () => restorePageRevision(selected.item),
      "",
      close,
      () => setRestoreFailed(true),
    );
  };
  return {
    ...data,
    restoreRevision,
    restoreFailed,
    busy,
    loadMore: () => {
      if (!busy) data.loadMore();
    },
  };
}
function HistoryDialog({
  itemId,
  close,
  finalFocus,
}: {
  itemId: string | null;
  close: () => void;
  finalFocus?: PanelFocus;
}) {
  const model = useHistoryDialogModel({ itemId, close });
  const readOnly = useVault(isWorkspaceReadOnly);
  return (
    <Modal title="変更履歴" close={close} dismissible={!model.busy} finalFocus={finalFocus}>
      <p>暗号化して保存された、このページの過去のバージョンです。</p>
      <div className={panelStyles.historyList} data-testid="history-list">
        {model.rows.map((row) => (
          <HistoryRow key={row.revision.id} row={row} model={model} />
        ))}
        {model.status === "loading" && <p>履歴を読み込んでいます…</p>}
        {model.status === "error" && <Notice variant="error">履歴を読み込めませんでした。</Notice>}
        {model.status === "ready" && !model.rows.length && <p>変更履歴はまだありません。</p>}
        {model.hasMore && (
          <div className={styles.actions}>
            <Button
              label="さらに読み込む"
              size="sm"
              busy={model.loadingMore}
              disabled={model.busy}
              onClick={model.loadMore}
            />
          </div>
        )}
      </div>
      {model.selected && (
        <section aria-label="選択した履歴">
          <h3>選択した履歴</h3>
          <time dateTime={new Date(model.selected.date).toISOString()}>
            {new Date(model.selected.date).toLocaleString("ja-JP")}
          </time>
          <PagePreview key={model.selected.id} item={model.selected.item} />
          {model.restoreFailed && (
            <Notice variant="error">
              復元できませんでした。未保存の変更がある場合は、閉じて保存を再試行してください。
            </Notice>
          )}
          {model.busy && <output>復元しています…</output>}
          {!readOnly && (
            <div className={styles.actions}>
              <Button
                label="この版を復元"
                variant="primary"
                busy={model.busy}
                disabled={model.loadingMore}
                onClick={model.restoreRevision}
              />
            </div>
          )}
        </section>
      )}
    </Modal>
  );
}

function HistoryRow({
  row,
  model,
}: {
  row: ReturnType<typeof useHistoryDialogModel>["rows"][number];
  model: ReturnType<typeof useHistoryDialogModel>;
}) {
  const { revision, select } = row;
  return (
    <div className={panelStyles.historyRow}>
      <div>
        <strong>{revision.item.title}</strong>
        <small>{new Date(revision.date).toLocaleString("ja-JP")}</small>
      </div>
      <Button
        label="内容を確認"
        size="sm"
        aria-label={`${revision.item.title} ${new Date(revision.date).toLocaleString("ja-JP")} の内容を確認`}
        aria-pressed={model.selected?.id === revision.id}
        disabled={model.busy || model.loadingMore}
        onClick={select}
      />
    </div>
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
function fetchConflictRows(
  request: { sequence: number },
  setState: (state: ConflictsState) => void,
) {
  const seq = ++request.sequence;
  conflicts()
    .then((rows) => {
      if (request.sequence === seq) setState({ status: "ready", conflicts: rows });
      return;
    })
    .catch((error) => {
      if (request.sequence !== seq) return;
      setState({ status: "error" });
      report(error);
    });
}

function useConflictChoices(close: () => void) {
  const { busy, perform } = useAsyncAction();
  const scope = useVault(scopeOf);
  const requestSeq = useRef({ sequence: 0 });
  const [state, setState] = useState<ConflictsState>({ status: "loading" });
  useEffect(() => {
    const request = requestSeq.current;
    fetchConflictRows(request, setState);
    return () => {
      request.sequence++;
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
            select: () => {
              const current = useVault.getState();
              if (current.phase !== "open" || scopeOf(current) !== scope) return;
              if (isWorkspaceReadOnly(current)) return;
              return perform(
                async () => {
                  await resolve(conflict.id, choice, conflict);
                  return conflicts();
                },
                "",
                applyConflicts,
                () => setState({ status: "error" }),
              );
            },
          })),
        }))
      : [];
  const reload = () => {
    setState({ status: "loading" });
    fetchConflictRows(requestSeq.current, setState);
  };
  return { status: state.status, rows, busy, reload };
}
function ConflictsDialog({ close, finalFocus }: { close: () => void; finalFocus?: PanelFocus }) {
  const { status, rows, busy, reload } = useConflictChoices(close);
  const readOnly = useVault(isWorkspaceReadOnly);
  return (
    <Modal title="編集内容を確認" close={close} dismissible={!busy} finalFocus={finalFocus}>
      <p>複数の端末で同じページが編集されました。残す内容を選択してください。</p>
      {status === "loading" && <p>競合を読み込んでいます…</p>}
      {status === "error" && (
        <>
          <Notice variant="error">
            競合を確認できませんでした。最新の内容を読み込んでください。
          </Notice>
          <Button label="最新の内容を読み込む" disabled={busy} onClick={reload} />
        </>
      )}
      {busy && <output>競合を解決しています…</output>}
      {status === "ready" && !rows.length && <p>未解決の競合はありません。</p>}
      {rows.map(({ conflict: c, choices }) => (
        <div className={panelStyles.conflictCard} key={c.id}>
          <h3>{c.localItem.title}</h3>
          <div className={panelStyles.conflictPreview}>
            <div className={panelStyles.conflictPane}>
              <strong>この端末</strong>
              <PagePreview key={c.local.revisionId} item={c.localItem} />
              {c.local.deleted && <p>削除されたページ</p>}
            </div>
            <div className={panelStyles.conflictPane}>
              <strong>別の端末</strong>
              <PagePreview key={c.remote.revisionId} item={c.remoteItem} />
              {c.remote.deleted && <p>削除されたページ</p>}
            </div>
          </div>
          {!readOnly && (
            <div className={styles.actions}>
              {choices.map(({ choice, label, select }) => (
                <Button key={choice} label={label} size="sm" disabled={busy} onClick={select} />
              ))}
            </div>
          )}
        </div>
      ))}
    </Modal>
  );
}

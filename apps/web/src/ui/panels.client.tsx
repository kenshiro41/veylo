import { lazy, Suspense, useEffect, useState } from "react";
import { Button } from "@astryxdesign/core/Button";
import {
  useVault,
  history,
  conflicts,
  save,
  remove,
  resolve,
  report,
} from "../application/vault.client";
import { Modal } from "./components.client";
import { useAsyncAction } from "./use-async-action";
import type { Panel } from "./panel";
import SettingsPanel from "./settings.client";
import RestoreDialog from "./restore.client";

const NotionImportForm = lazy(() => import("./notion-import.client"));
export default function Panels({
  panel,
  close,
  open,
}: {
  panel: Exclude<Panel, null>;
  close: () => void;
  open: (panel: Panel) => void;
}) {
  if (panel === "import")
    return (
      <Modal title="Notionからインポート" close={close}>
        <Suspense fallback={<p>読み込んでいます…</p>}>
          <NotionImportForm close={close} />
        </Suspense>
      </Modal>
    );
  if (panel === "restore") return <RestoreDialog close={close} />;
  if (panel === "delete") return <DeleteDialog close={close} />;
  if (panel === "history") return <PageHistory close={close} />;
  if (panel === "conflicts") return <ConflictsDialog close={close} />;
  return (
    <SettingsPanel
      initialSection={panel === "workspaces" ? "workspaces" : "general"}
      close={close}
      open={open}
    />
  );
}

function DeleteDialog({ close }: { close: () => void }) {
  const item = useVault((state) => state.items.find((i) => i.id === state.selected));
  const { busy, perform } = useAsyncAction();
  return (
    <Modal title="このページを削除しますか？" close={close}>
      <p>削除は端末間で同期されます。暗号化された変更履歴は保持されます。</p>
      <div className="modal-actions">
        <Button label="キャンセル" onClick={close} />
        <Button
          label="削除する"
          variant="destructive"
          isLoading={busy}
          onClick={() =>
            void perform(
              async () => {
                if (item) await remove(item);
              },
              "",
              close,
            )
          }
        />
      </div>
    </Modal>
  );
}

function PageHistory({ close }: { close: () => void }) {
  const selected = useVault((state) => state.selected);
  return <HistoryDialog key={selected} itemId={selected} close={close} />;
}

function HistoryDialog({ itemId, close }: { itemId: string | null; close: () => void }) {
  const { perform } = useAsyncAction();
  const [revisions, setRevisions] = useState<Awaited<ReturnType<typeof history>>>([]);
  useEffect(() => {
    if (!itemId) return;
    let active = true;
    void history(itemId)
      .then((rows) => {
        if (active) setRevisions(rows);
      })
      .catch((error) => {
        if (active) report(error);
      });
    return () => {
      active = false;
    };
  }, [itemId]);
  return (
    <Modal title="変更履歴" close={close}>
      <p>暗号化して保存された、このページの過去のバージョンです。</p>
      <div className="history-list">
        {revisions.map((r) => (
          <div key={r.id}>
            <div>
              <strong>{r.item.title}</strong>
              <small>{new Date(r.date).toLocaleString("ja-JP")}</small>
            </div>
            <Button
              label="復元"
              size="sm"
              onClick={() => void perform(() => save(r.item), "", close)}
            />
          </div>
        ))}
        {!revisions.length && <p>履歴を読み込んでいます…</p>}
      </div>
    </Modal>
  );
}

function ConflictsDialog({ close }: { close: () => void }) {
  const { perform } = useAsyncAction();
  const [conflictList, setConflicts] = useState<Awaited<ReturnType<typeof conflicts>>>([]);
  useEffect(() => {
    let active = true;
    void conflicts()
      .then((rows) => {
        if (active) setConflicts(rows);
      })
      .catch((error) => {
        if (active) report(error);
      });
    return () => {
      active = false;
    };
  }, []);
  return (
    <Modal title="編集内容を確認" close={close}>
      <p>複数の端末で同じページが編集されました。残す内容を選択してください。</p>
      {conflictList.map((c) => (
        <div className="conflict-card" key={c.id}>
          <h3>{c.localItem.title}</h3>
          <div className="conflict-preview">
            <div>
              <strong>この端末</strong>
              <p>{c.localItem.title}</p>
              <pre>{JSON.stringify(c.localItem.blocks, null, 2).slice(0, 1000)}</pre>
            </div>
            <div>
              <strong>別の端末</strong>
              <p>{c.remoteItem.title}</p>
              <pre>{JSON.stringify(c.remoteItem.blocks, null, 2).slice(0, 1000)}</pre>
            </div>
          </div>
          <div className="modal-actions">
            {(["local", "remote", "both"] as const).map((choice, i) => (
              <Button
                key={choice}
                label={["この端末を残す", "別の端末を残す", "両方を残す"][i]}
                size="sm"
                onClick={() =>
                  void perform(async () => {
                    await resolve(c.id, choice);
                    setConflicts(await conflicts());
                  })
                }
              />
            ))}
          </div>
        </div>
      ))}
    </Modal>
  );
}

import { lazy, Suspense, useEffect, useState } from "react";
import { useVault, remove } from "@/application/vault.client";
import { useAsyncAction } from "@/ui/hooks/use-async-action";
import { OfflineDialog } from "@/ui/pages/offline-dialog.client";
import { TrashDialog } from "@/ui/pages/trash-dialog.client";
import { VaultQuickOpenDialog } from "@/ui/pages/vault-quick-open-dialog.client";
import { displayPageTitle, revisionScope, type Panel, type PanelFocus } from "@/ui/panel";
import { Button } from "@/ui/primitives/button.client";
import { Notice } from "@/ui/primitives/notice.client";
import type RevisionPanel from "@/ui/revision-panel.client";
import RestoreDialog from "@/ui/settings/restore.client";
import { RevocationRotationPanel } from "@/ui/settings/rotation-settings.client";
import SettingsPanel from "@/ui/settings/settings.client";
import { Modal } from "@/ui/vault-dialog.client";
import styles from "@/ui/primitives/surface.module.css";
const NotionImportForm = lazy(() => import("@/ui/settings/notion-import.client"));
export default function Panels({
  panel,
  close,
  open,
  finalFocus,
  recentPageIds,
  targetPageId,
}: {
  panel: Exclude<Panel, null>;
  close: () => void;
  open: (panel: Panel) => void;
  finalFocus?: PanelFocus;
  recentPageIds?: readonly string[];
  targetPageId?: string;
}) {
  if (panel === "offline") return <OfflineDialog close={close} finalFocus={finalFocus} />;
  if (panel === "trash") return <TrashDialog close={close} finalFocus={finalFocus} />;
  if (panel === "quick-open") {
    return <VaultQuickOpenDialog close={close} finalFocus={finalFocus} recentIds={recentPageIds} />;
  }
  if (panel === "import") {
    return (
      <Modal title="Markdown・Obsidian・Notionからインポート" close={close} finalFocus={finalFocus}>
        <Suspense fallback={<p>読み込んでいます…</p>}>
          <NotionImportForm close={close} />
        </Suspense>
      </Modal>
    );
  }
  if (panel === "restore") return <RestoreDialog close={close} finalFocus={finalFocus} />;
  if (panel === "rotation") {
    return <RevocationRotationPanel close={close} open={open} finalFocus={finalFocus} />;
  }
  if (panel === "delete") {
    return <DeleteDialog close={close} finalFocus={finalFocus} targetPageId={targetPageId} />;
  }
  if (panel === "history" || panel === "conflicts") {
    return <RevisionPanelLoader key={panel} panel={panel} close={close} finalFocus={finalFocus} />;
  }
  return (
    <SettingsPanel
      initialSection={panel === "settings" ? "general" : panel}
      finalFocus={finalFocus}
      close={close}
      open={open}
    />
  );
}
type RevisionModuleState =
  | { status: "loading" }
  | { status: "ready"; Panel: typeof RevisionPanel }
  | { status: "error" };

function useRevisionModule() {
  const [state, setState] = useState<RevisionModuleState>({ status: "loading" });
  useEffect(() => {
    let active = true;
    import("@/ui/revision-panel.client")
      .then((module) => {
        if (active) setState({ status: "ready", Panel: module.default });
        return;
      })
      .catch(() => {
        if (active) setState({ status: "error" });
      });
    return () => {
      active = false;
    };
  }, []);
  return state;
}

function RevisionPanelLoader({
  panel,
  close,
  finalFocus,
}: {
  panel: "history" | "conflicts";
  close: () => void;
  finalFocus?: PanelFocus;
}) {
  const phase = useVault((state) => state.phase);
  const scope = useVault(revisionScope);
  if (phase !== "open") return null;
  return <RevisionPanelContent key={scope} panel={panel} close={close} finalFocus={finalFocus} />;
}

function RevisionPanelContent({
  panel,
  close,
  finalFocus,
}: {
  panel: "history" | "conflicts";
  close: () => void;
  finalFocus?: PanelFocus;
}) {
  const state = useRevisionModule();
  const action = useAsyncAction();
  return (
    <Modal
      title={panel === "history" ? "変更履歴" : "編集内容を確認"}
      close={close}
      dismissible={!action.busy}
      size={panel === "conflicts" ? "lg" : "md"}
      finalFocus={finalFocus}
    >
      {state.status === "ready" && <state.Panel panel={panel} close={close} action={action} />}
      {state.status === "loading" && <output>読み込んでいます…</output>}
      {state.status === "error" && (
        <Notice variant="error">
          画面を読み込めませんでした。接続を確認して、必要に応じてページを再読み込みしてください。
        </Notice>
      )}
    </Modal>
  );
}

function useDeleteDialogModel(close: () => void, targetPageId?: string) {
  const item = useVault((state) => {
    const id = targetPageId ?? state.selected;
    return state.items.find((i) => i.id === id);
  });
  const { busy, perform } = useAsyncAction();
  const deletePage = () =>
    perform(
      async () => {
        if (item && !item.locked) await remove(item);
      },
      "",
      close,
    );
  return { item, busy, deletePage };
}
function DeleteDialog({
  close,
  finalFocus,
  targetPageId,
}: {
  close: () => void;
  finalFocus?: PanelFocus;
  targetPageId?: string;
}) {
  const { item, busy, deletePage } = useDeleteDialogModel(close, targetPageId);
  const targetLabel = item ? `「${displayPageTitle(item.title)}」を` : "";
  return (
    <Modal title="このページを削除しますか？" close={close} finalFocus={finalFocus}>
      <p>
        {targetLabel}
        ゴミ箱に移動し、端末間で同期します。子ページは一つ上の階層に移動します。暗号化された変更履歴は保持されます。
      </p>
      <div className={styles.actions}>
        <Button label="キャンセル" onClick={close} />
        <Button
          label="削除する"
          variant="destructive"
          busy={busy}
          disabled={!item || item.locked}
          onClick={deletePage}
        />
      </div>
    </Modal>
  );
}

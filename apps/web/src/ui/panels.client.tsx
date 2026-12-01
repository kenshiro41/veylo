import { lazy, Suspense, useEffect, useState } from "react";
import { useVault, remove } from "@/application/vault.client";
import { useAsyncAction } from "@/ui/hooks/use-async-action";
import { type Panel, type PanelFocus } from "@/ui/panel";
import { Button } from "@/ui/primitives/button.client";
import { Notice } from "@/ui/primitives/notice.client";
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
  if (panel === "history" || panel === "conflicts")
    return <RevisionPanelLoader key={panel} panel={panel} close={close} finalFocus={finalFocus} />;
  return (
    <SettingsPanel
      initialSection={panel === "settings" ? "general" : panel}
      finalFocus={finalFocus}
      close={close}
      open={open}
    />
  );
}
type RevisionPanelModule = typeof import("@/ui/revision-panel.client");
type RevisionModuleState =
  | { status: "loading" }
  | { status: "ready"; Panel: RevisionPanelModule["default"] }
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
  if (phase !== "open") return null;
  return <RevisionPanelContent panel={panel} close={close} finalFocus={finalFocus} />;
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
  if (state.status === "ready")
    return <state.Panel panel={panel} close={close} finalFocus={finalFocus} />;
  return (
    <Modal
      title={panel === "history" ? "変更履歴" : "編集内容を確認"}
      close={close}
      finalFocus={finalFocus}
    >
      {state.status === "loading" ? (
        <output>読み込んでいます…</output>
      ) : (
        <Notice variant="error">
          画面を読み込めませんでした。接続を確認して、必要に応じてページを再読み込みしてください。
        </Notice>
      )}
    </Modal>
  );
}

function useDeleteDialogModel(close: () => void) {
  const item = useVault((state) => state.items.find((i) => i.id === state.selected));
  const { busy, perform } = useAsyncAction();
  const deletePage = () =>
    perform(
      async () => {
        if (item) await remove(item);
      },
      "",
      close,
    );
  return { busy, deletePage };
}
function DeleteDialog({ close }: { close: () => void }) {
  const { busy, deletePage } = useDeleteDialogModel(close);
  return (
    <Modal title="このページを削除しますか？" close={close}>
      <p>削除は端末間で同期されます。暗号化された変更履歴は保持されます。</p>
      <div className={styles.actions}>
        <Button label="キャンセル" onClick={close} />
        <Button label="削除する" variant="destructive" busy={busy} onClick={deletePage} />
      </div>
    </Modal>
  );
}

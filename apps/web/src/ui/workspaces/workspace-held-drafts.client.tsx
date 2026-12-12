import { shallow } from "@tanstack/react-store";
import { useEffect, useState } from "react";
import {
  copyHeldWorkspaceDraftsToPersonal,
  listHeldWorkspaceDrafts,
  publishHeldWorkspaceDrafts,
  useVault,
} from "@/application/vault.client";
import { type HeldWorkspaceDraftSummary } from "@/application/workspaces/workspace-held-drafts.client";
import { type useAsyncAction } from "@/ui/hooks/use-async-action";
import { Button } from "@/ui/primitives/button.client";
import { Notice } from "@/ui/primitives/notice.client";
import { SectionHeading } from "@/ui/primitives/section-heading.client";
import styles from "@/ui/primitives/surface.module.css";

type HeldDraftActionProps = {
  connected: boolean;
  busy: boolean;
  perform: ReturnType<typeof useAsyncAction>["perform"];
};

function useHeldDraftItemModel(
  entry: HeldWorkspaceDraftSummary,
  perform: HeldDraftActionProps["perform"],
  onResolved: () => void,
) {
  const handleCopy = () =>
    perform(
      () => copyHeldWorkspaceDraftsToPersonal(entry.workspaceId),
      ({ copiedPages, copiedAttachments }) =>
        copiedPages + copiedAttachments > 0
          ? "下書きを個人保管庫へコピーしました。元の下書きはこの端末に残ります。"
          : "個人保管庫へのコピーは 0 件でした。",
      onResolved,
    );
  const handlePublish = () =>
    perform(
      () => publishHeldWorkspaceDrafts(entry.workspaceId),
      "下書きを再暗号化して送信待ちに追加しました。画面上部の同期ステータスで確認できます。",
      onResolved,
    );
  return { handleCopy, handlePublish };
}

function HeldWorkspaceDraftItem({
  entry,
  connected,
  busy,
  perform,
  onResolved,
}: HeldDraftActionProps & {
  entry: HeldWorkspaceDraftSummary;
  onResolved: () => void;
}) {
  const { handleCopy, handlePublish } = useHeldDraftItemModel(entry, perform, onResolved);
  return (
    <Notice block>
      <p>
        「{entry.workspaceName}」に未送信の下書き（ページ {entry.draftCount} 件・添付{" "}
        {entry.attachmentCount} 件）が保持されています。
      </p>
      {entry.pages.length > 0 && (
        <ul>
          {entry.pages.map((item) => (
            <li key={item.id}>{item.title}</li>
          ))}
        </ul>
      )}
      <div className={styles.actionsCompact}>
        <Button label="個人保管庫へコピー" busy={busy} onClick={handleCopy} />
        {entry.canPublish && (
          <Button
            label="共有の送信待ちに追加"
            busy={busy}
            disabled={!connected}
            onClick={handlePublish}
          />
        )}
      </div>
    </Notice>
  );
}

function useHeldWorkspaceDraftsModel() {
  const refreshKey = useVault(
    (state) =>
      state.phase === "open" && state.bundle
        ? `${state.bundle.id}:${state.workspaceId ?? ""}:${state.pending}:${state.workspaces.length}`
        : "",
    { compare: shallow },
  );
  const [drafts, setDrafts] = useState<HeldWorkspaceDraftSummary[]>([]);
  const [refreshTick, setRefreshTick] = useState(0);
  const activeKey = refreshKey ? `${refreshKey}:${refreshTick}` : "";

  useEffect(() => {
    if (!activeKey) return;
    let active = true;
    const load = async () => {
      try {
        const next = await listHeldWorkspaceDrafts();
        if (active) setDrafts(next);
      } catch {
        if (active) setDrafts([]);
      }
    };
    load().catch(() => {});
    return () => {
      active = false;
    };
  }, [activeKey]);

  const handleResolved = () => setRefreshTick((value) => value + 1);
  return { drafts: activeKey ? drafts : [], handleResolved };
}

export function HeldWorkspaceDraftsNotice({ connected, busy, perform }: HeldDraftActionProps) {
  const { drafts, handleResolved } = useHeldWorkspaceDraftsModel();
  if (!drafts.length) return null;
  return (
    <>
      <SectionHeading>保持された下書き</SectionHeading>
      {drafts.map((entry) => (
        <HeldWorkspaceDraftItem
          key={entry.workspaceId}
          entry={entry}
          connected={connected}
          busy={busy}
          perform={perform}
          onResolved={handleResolved}
        />
      ))}
    </>
  );
}

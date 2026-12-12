import { useQuery, useQueryClient } from "@tanstack/react-query";
import { type ComponentProps, useRef, useState } from "react";
import * as v from "valibot";
import { useVault, inviteToWorkspace } from "@/application/vault.client";
import {
  invitationHashPrefix,
  parseWorkspaceInvitation,
} from "@/application/workspaces/workspace-invitation.client";
import type { useAsyncAction } from "@/ui/hooks/use-async-action";
import { Button } from "@/ui/primitives/button.client";
import { Field } from "@/ui/primitives/field.client";
import { SectionHeading } from "@/ui/primitives/section-heading.client";
import { queryKeys } from "@/ui/query-client";
import { api } from "@veylo/api-client";
import { type WorkspaceRole, workspaceRoleSchema } from "@veylo/shared";
import styles from "./workspace.module.css";
import surface from "@/ui/primitives/surface.module.css";
import { WorkspaceRoleOptions, roleLabels } from "./workspace-role-options.client";

type InvitationProps = { connected: boolean } & Pick<ReturnType<typeof useAsyncAction>, "busy" | "perform"> & {
  workspaceId: string;
};

function useWorkspaceInvitations({ workspaceId, perform }: InvitationProps) {
  const userId = useVault((state) => state.session?.userId);
  const deviceId = useVault((state) => state.session?.deviceId);
  const queryClient = useQueryClient();
  const [showPending, setShowPending] = useState(false);
  const [invitation, setInvitation] = useState("");
  const [role, setRole] = useState<WorkspaceRole>("viewer");
  const queryKey = [...queryKeys.workspacesRoot, workspaceId, "invitations", userId, deviceId];
  const toggle = useRef<HTMLButtonElement>(null);
  const refresh = () => queryClient.invalidateQueries({ queryKey, exact: true });
  const changeRole: NonNullable<ComponentProps<"select">["onChange"]> = (event) => {
    setRole(v.parse(workspaceRoleSchema, event.target.value));
    setInvitation("");
  };
  const issue = () =>
    perform(
      async () => {
        const code = await inviteToWorkspace(role);
        await refresh();
        return code;
      },
      "招待リンクを発行しました",
      (code) => setInvitation(`${location.origin}/${invitationHashPrefix}${code}`),
    );
  const copy = () =>
    perform(() => navigator.clipboard.writeText(invitation), "招待リンクをコピーしました");
  const cancel = (id: string) =>
    perform(
      async () => {
        await api.v1.workspaces.invitations.cancel(workspaceId, id);
        queryClient.setQueryData<Awaited<ReturnType<typeof api.v1.workspaces.invitations.list>>>(
          queryKey,
          (items) => items?.filter((item) => item.id !== id),
        );
        await refresh();
      },
      "招待を取り消しました",
      () => {
        if (parseWorkspaceInvitation(invitation)?.id === id) setInvitation("");
        toggle.current?.focus();
      },
    );
  const togglePending = () => setShowPending(!showPending);
  return {
    role,
    changeRole,
    issue,
    invitation,
    copy,
    showPending,
    queryKey,
    toggle,
    togglePending,
    cancel,
  };
}

const invitationExpiry = new Intl.DateTimeFormat("ja-JP", {
  dateStyle: "medium",
  timeStyle: "short",
});

export function WorkspaceInvitations(props: InvitationProps) {
  const { connected, busy } = props;
  const {
    issue,
    invitation,
    copy,
    role,
    changeRole,
    showPending,
    queryKey,
    toggle,
    togglePending,
    cancel,
  } = useWorkspaceInvitations(props);
  const show = showPending && connected;
  return (
    <>
      <SectionHeading>メンバーを招待</SectionHeading>
      <p>招待リンクは7日間有効で、1回だけ使えます。</p>
      <Field label="招待するメンバーの権限">
        <select value={role} onChange={changeRole} disabled={!connected || busy}>
          <WorkspaceRoleOptions />
        </select>
      </Field>
      <div className={surface.actionsCompact}>
        <Button label="招待リンクを発行" busy={busy} disabled={!connected} onClick={issue} />
        <Button
          ref={toggle}
          label="未使用の招待を管理"
          aria-expanded={show}
          disabled={!connected}
          onClick={togglePending}
        />
      </div>
      {invitation && connected && (
        <>
          <Field label="招待リンク">
            <textarea value={invitation} readOnly rows={3} spellCheck={false} />
          </Field>
          <Button label="招待リンクをコピー" onClick={copy} />
          <p className={surface.muted}>招待リンクは、参加してほしい相手だけに送ってください。</p>
        </>
      )}
      {show && <PendingWorkspaceInvitations {...props} queryKey={queryKey} cancel={cancel} />}
    </>
  );
}

type PendingInvitationProps = Pick<InvitationProps, "workspaceId" | "busy" | "perform"> & {
  queryKey: readonly (string | undefined)[];
  cancel: (id: string) => void;
};

function usePendingWorkspaceInvitations({
  workspaceId,
  queryKey,
  perform,
  cancel,
}: PendingInvitationProps) {
  const pending = useQuery({
    queryKey,
    queryFn: ({ signal }) => api.v1.workspaces.invitations.list(workspaceId, signal),
  });
  const retry = () => perform(() => pending.refetch());
  const rows = (pending.data ?? []).map((row) => ({ ...row, cancel: () => cancel(row.id) }));
  return { pending, retry, rows };
}

function PendingWorkspaceInvitations(props: PendingInvitationProps) {
  const { busy } = props;
  const { pending, retry, rows } = usePendingWorkspaceInvitations(props);
  if (pending.isError) {
    return <Button label="未使用の招待を再取得" busy={busy} onClick={retry} />;
  }
  if (pending.isPending) return <output>招待を取得しています…</output>;
  if (!rows.length) return <output>未使用の招待はありません。</output>;
  return (
    <>
      <p>招待を取り消すと新しい参加を拒否します。取得済みのデータや鍵は回収できません。</p>
      <ul className={styles.managementList} aria-label="未使用の招待">
        {rows.map(({ id, role, expiresAt, cancel }) => (
          <li key={id} className={styles.invitationRow}>
            <span>
              {roleLabels[role]} · 有効期限 {invitationExpiry.format(expiresAt)}
              <span className={surface.muted}> · {id}</span>
            </span>
            <Button
              label="取り消す"
              aria-label={`招待 ${id} を取り消す`}
              size="sm"
              busy={busy}
              onClick={cancel}
            />
          </li>
        ))}
      </ul>
    </>
  );
}

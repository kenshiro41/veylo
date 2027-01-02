import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type ChangeEvent, useState } from "react";
import * as v from "valibot";
import {
  previewWorkspaceRosterChange,
  refreshWorkspaces,
  rotateWorkspaceKeys,
  stopSharing,
  useVault,
} from "@/application/vault.client";
import {
  hasDuplicateDisplayNames,
  memberDisplayLabel,
} from "@/application/workspaces/workspace-member-profiles.client";
import type { useAsyncAction } from "@/ui/hooks/use-async-action";
import { Button } from "@/ui/primitives/button.client";
import { Notice } from "@/ui/primitives/notice.client";
import { SectionHeading } from "@/ui/primitives/section-heading.client";
import { queryKeys } from "@/ui/query-client";
import { api } from "@veylo/api-client";
import {
  PQ_REVIEW,
  type Workspace,
  type WorkspaceMember,
  type WorkspaceRole,
  workspaceRoleSchema,
} from "@veylo/shared";
import { useMemberProfiles } from "./use-member-profiles.client";
import { WorkspaceAdmissionPanel } from "./workspace-admission.client";
import { WorkspaceInvitations } from "./workspace-invitations.client";
import {
  LegacyWorkspaceStopSharing,
  RosterSummary,
  WorkspaceDeviceVerification,
  WorkspaceKeyRotation,
} from "./workspace-key-settings.client";
import { type MemberRowView, WorkspaceMemberList } from "./workspace-member-list.client";
import { WorkspaceOwnerReset } from "./workspace-owner-reset.client";
import { WorkspaceRotationSubmit } from "./workspace-rotation-submit.client";

const EMPTY_MEMBERS: WorkspaceMember[] = [];

type WorkspaceSharingProps = {
  workspace: Workspace;
  owner: boolean;
  connected: boolean;
} & Pick<ReturnType<typeof useAsyncAction>, "busy" | "perform">;

function buildMemberRows(params: {
  memberList: WorkspaceMember[];
  profiles: ReturnType<typeof useMemberProfiles>["profiles"];
  avatarUrls: ReturnType<typeof useMemberProfiles>["avatarUrls"];
  selectedIds: string[];
  toggleId: (id: string) => void;
  changeRole: (
    memberId: string,
    event: ChangeEvent<HTMLSelectElement>,
  ) => Promise<void> | undefined;
}): MemberRowView[] {
  const { memberList, profiles, avatarUrls, selectedIds, toggleId, changeRole } = params;
  return memberList.map((member) => {
    const displayName = profiles.get(member.userId)?.displayName;
    return {
      ...member,
      displayName,
      label: memberDisplayLabel(displayName),
      avatarUrl: avatarUrls.get(member.userId),
      selected: member.id ? selectedIds.includes(member.id) : false,
      toggleSelected: () => {
        if (member.id) toggleId(member.id);
      },
      changeRole: (event) => {
        if (member.id) changeRole(member.id, event)?.catch(() => {});
      },
    };
  });
}

function useWorkspaceMembersQuery(workspace: Workspace, connected: boolean) {
  const userId = useVault((state) => state.session?.userId);
  const deviceId = useVault((state) => state.session?.deviceId);
  const queryClient = useQueryClient();
  const queryKey = queryKeys.workspaceMembers(userId, deviceId, workspace.id);
  const membersQuery = useQuery({
    queryKey: connected ? queryKey : queryKeys.disabledWorkspaceMembers(workspace.id),
    queryFn: ({ signal }) => api.v1.workspaces.members.list(workspace.id, signal),
    enabled: connected,
  });
  const updateRoleMutation = useMutation({
    mutationFn: ({ memberId, role }: { memberId: string; role: WorkspaceRole }) =>
      api.v1.workspaces.members.update(workspace.id, memberId, { role }),
    onSuccess: (_data, { memberId, role }) => {
      queryClient.setQueryData<WorkspaceMember[]>(queryKey, (list) =>
        list?.map((row) => (row.id === memberId ? { ...row, role } : row)),
      );
    },
  });
  const clearMembers = () => queryClient.setQueryData<WorkspaceMember[]>(queryKey, []);
  return { userId, membersQuery, updateRoleMutation, clearMembers };
}

function useRoleChangePreview(
  workspaceId: string,
  refresh: () => Promise<unknown>,
  perform: WorkspaceSharingProps["perform"],
) {
  const [rolePreview, setRolePreview] =
    useState<Awaited<ReturnType<typeof previewWorkspaceRosterChange>>>();
  const cancelRoleChange = () => setRolePreview(undefined);
  const previewRole = (memberId: string, role: WorkspaceRole) =>
    import.meta.env.DEV || PQ_REVIEW
      ? perform(
          () => previewWorkspaceRosterChange(workspaceId, { membershipId: memberId, role }),
          "",
          setRolePreview,
        )
      : undefined;
  const applyRoleChange = (recoveryKey?: string) =>
    perform(
      async () => {
        if (!rolePreview) throw new Error("権限変更を確認してください");
        await rotateWorkspaceKeys(workspaceId, rolePreview.approval, recoveryKey);
        await refresh();
      },
      "メンバーの権限を変更しました",
      cancelRoleChange,
    );
  return { rolePreview, previewRole, cancelRoleChange, applyRoleChange };
}

function useWorkspaceMembers({ workspace, connected, perform }: WorkspaceSharingProps) {
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [searchQuery, setSearchQuery] = useState("");
  const { userId, membersQuery, updateRoleMutation, clearMembers } = useWorkspaceMembersQuery(
    workspace,
    connected,
  );
  const memberList = connected ? (membersQuery.data ?? EMPTY_MEMBERS) : EMPTY_MEMBERS;
  const { profiles, avatarUrls } = useMemberProfiles(workspace, memberList, connected);
  const refresh = () => membersQuery.refetch({ throwOnError: true });
  const { rolePreview, previewRole, cancelRoleChange, applyRoleChange } = useRoleChangePreview(
    workspace.id,
    refresh,
    perform,
  );
  const handleSearchChange = (event: ChangeEvent<HTMLInputElement>) =>
    setSearchQuery(event.target.value);
  const reload = () =>
    perform(async () => {
      await Promise.all([
        membersQuery.refetch({ throwOnError: true }),
        refreshWorkspaces().catch(() => {}),
      ]);
    });
  const changeRole = (memberId: string, event: ChangeEvent<HTMLSelectElement>) => {
    const role = v.parse(workspaceRoleSchema, event.target.value);
    if (!workspace.grantRequired) {
      return perform(
        () => updateRoleMutation.mutateAsync({ memberId, role }),
        "メンバーの権限を変更しました",
      );
    }
    return previewRole(memberId, role);
  };
  const toggleId = (id: string) =>
    setSelectedIds((current) =>
      current.includes(id) ? current.filter((item) => item !== id) : [...current, id],
    );
  const rows = buildMemberRows({
    memberList,
    profiles,
    avatarUrls,
    selectedIds,
    toggleId,
    changeRole,
  });
  const ownerDisplayName = profiles.get(workspace.ownerId)?.displayName;
  const ownerDisplay = {
    displayName: ownerDisplayName,
    label: memberDisplayLabel(ownerDisplayName),
    avatarUrl: avatarUrls.get(workspace.ownerId),
  };
  const hasDuplicates = hasDuplicateDisplayNames([
    ownerDisplayName,
    ...rows.map((row) => row.displayName),
  ]);
  const revoke = () => perform(() => stopSharing(), "共有を停止して鍵を更新しました", clearMembers);
  return {
    userId,
    ownerDisplay,
    rows,
    searchQuery,
    handleSearchChange,
    hasDuplicates,
    reload,
    refresh,
    revoke,
    membersQuery,
    rolePreview,
    cancelRoleChange,
    applyRoleChange,
  };
}

type MembersModel = ReturnType<typeof useWorkspaceMembers>;

export function WorkspaceSharing(props: WorkspaceSharingProps) {
  const { workspace, owner, connected, busy, perform } = props;
  const model = useWorkspaceMembers(props);
  const { reload, rows, membersQuery } = model;
  const reviewKeys = import.meta.env.DEV || PQ_REVIEW;
  return (
    <>
      {workspace.rotationPending && (
        <WorkspaceRotationNotice owner={owner} role={workspace.role} reviewKeys={reviewKeys} />
      )}
      {workspace.keyPending && (
        <Notice>共有鍵を受け取るには所有者の端末を照合してください。</Notice>
      )}
      <SectionHeading>メンバー</SectionHeading>
      <WorkspaceMemberList
        workspace={workspace}
        owner={owner}
        connected={connected}
        busy={busy}
        userId={model.userId}
        ownerDisplay={model.ownerDisplay}
        rows={rows}
        searchQuery={model.searchQuery}
        onSearchChange={model.handleSearchChange}
        hasDuplicates={model.hasDuplicates}
        isError={membersQuery.isError}
        isPending={membersQuery.isPending}
        reviewKeys={reviewKeys}
      />
      <Button
        label="メンバー一覧を更新"
        disabled={!connected || busy || membersQuery.isFetching}
        onClick={reload}
      />
      {reviewKeys && connected && (
        <WorkspaceDeviceVerification
          workspace={workspace}
          owner={owner}
          members={rows}
          busy={busy}
          perform={perform}
        />
      )}
      {reviewKeys && connected && workspace.grantRequired && (
        <WorkspaceOwnerReset
          key={JSON.stringify([workspace.id, workspace.keyVersion, workspace.keyPending])}
          {...props}
        />
      )}
      {reviewKeys && owner && connected && workspace.grantRequired && (
        <WorkspaceAdmissionPanel
          key={JSON.stringify([workspace.id, workspace.keyVersion])}
          rotationPending={workspace.rotationPending}
          workspaceId={workspace.id}
          refresh={model.refresh}
          busy={props.busy}
          perform={props.perform}
        />
      )}
      {owner && <OwnerWorkspaceSharing {...props} model={model} reviewKeys={reviewKeys} />}
    </>
  );
}

function WorkspaceRoleConfirmation({
  model,
  busy,
  enabled,
}: {
  model: MembersModel;
  busy: boolean;
  enabled: boolean;
}) {
  const { rolePreview, applyRoleChange, cancelRoleChange } = model;
  if (!enabled || !rolePreview?.previous) return null;
  return (
    <section aria-label="権限変更の確認">
      <RosterSummary label="変更前" roster={rolePreview.previous} />
      <RosterSummary label="変更後" roster={rolePreview.approval.roster} />
      <Notice>表示されたアカウント、権限、端末の変更を本人と確認してください。</Notice>
      <WorkspaceRotationSubmit
        label="パスキーで権限変更を承認して鍵を更新"
        busy={busy}
        submit={applyRoleChange}
      />
      <Button label="キャンセル" disabled={busy} onClick={cancelRoleChange} />
    </section>
  );
}

function OwnerWorkspaceSharing({
  workspace,
  connected,
  busy,
  perform,
  model,
  reviewKeys,
}: WorkspaceSharingProps & { model: MembersModel; reviewKeys: boolean }) {
  const { rows, refresh, revoke } = model;
  const selected = rows.filter((member) => member.selected);
  return (
    <>
      <WorkspaceRoleConfirmation model={model} busy={busy} enabled={reviewKeys && connected} />
      {!workspace.rotationPending && !workspace.grantRequired && (
        <WorkspaceInvitations
          key={workspace.keyVersion ?? 1}
          workspaceId={workspace.id}
          connected={connected}
          busy={busy}
          perform={perform}
        />
      )}
      {reviewKeys && workspace.access && (
        <WorkspaceKeyRotation
          workspaceId={workspace.id}
          selected={selected}
          connected={connected}
          busy={busy}
          perform={perform}
          reload={refresh}
          allowStop={Boolean(workspace.grantRequired)}
          rotationPending={workspace.rotationPending}
        />
      )}
      {!workspace.grantRequired && !(PQ_REVIEW && workspace.rotationPending) && (
        <LegacyWorkspaceStopSharing busy={busy} connected={connected} revoke={revoke} />
      )}
    </>
  );
}

function WorkspaceRotationNotice({
  owner,
  role,
  reviewKeys,
}: {
  owner: boolean;
  role?: WorkspaceRole;
  reviewKeys: boolean;
}) {
  return (
    <Notice>
      共有鍵の更新までクラウドへの書き込みを停止しています。
      {role !== "viewer" && "新しい編集はこの端末に保存されます。"}
      {owner
        ? reviewKeys
          ? "脱退済みの参加資格や端末の変更を確認し、共有鍵を更新すると再開できます。"
          : "下の「全員への共有を停止して鍵を更新」で再開できます。"
        : "所有者が鍵を更新するまでお待ちください。"}
    </Notice>
  );
}

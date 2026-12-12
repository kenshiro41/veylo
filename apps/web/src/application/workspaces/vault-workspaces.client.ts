import * as v from "valibot";
import { reauthenticate } from "@/application/account/passkeys.client";
import { fetchKeyHistory, readKeyHistory } from "@/application/key-history.client";
import { type VaultActions } from "@/application/vault-actions.client";
import { type VaultRuntime, useVault, isWorkspaceReadOnly } from "@/application/vault-state.client";
import { parseWorkspaceInvitation } from "@/application/workspaces/workspace-invitation.client";
import {
  ensurePersonalWorkspace,
  reconcileWorkspaces,
  preservePendingWorkspaces,
} from "@/application/workspaces/workspace-list.client";
import { api, isApiErrorCode } from "@veylo/api-client";
import { type Unlocked, type WorkspaceHistoryReader, newWorkspace, workspaceCheckpointDigest } from "@veylo/crypto";
import {
  type KeyBundle,
  requireValue,
  workspaceNameSchema,
  type Workspace,
  type WorkspaceRole,
  type WorkspaceCheckpoint,
} from "@veylo/shared";
import { type LocalStore } from "@veylo/storage";
import {
  claimPendingWorkspaceGrants,
  workspaceGrantSessionDeviceId,
  unlockAndNameWorkspaces,
} from "./workspace-grant-claim.client";
import {
  joinInvitedWorkspace,
  publishWorkspaceInvitation,
} from "./workspace-invitation-publish.client";
import {
  cachedWorkspaceList,
  departSharedWorkspace,
  persistRemoteWorkspaces,
  publishPendingWorkspaceName,
  publishWorkspace,
  rememberWorkspace,
  saveWorkspaceName,
} from "./workspace-publication.client";
import { rotateSharedWorkspace, stopSharedWorkspace } from "./workspace-rotation.client";
import { type VerifiedWorkspaceCheckpoint } from "./workspace-trust.client";
import { type WorkspaceRosterApproval, previewWorkspaceRosterChange } from "./workspace-rotation-roster.client";
const set = useVault.setState;
export class VaultWorkspaces {
  constructor(
    private runtime: VaultRuntime,
    private actions: () => VaultActions,
  ) {}
  cachedWorkspaces = async (store = this.runtime.requireStore()) => cachedWorkspaceList(store);
  fetchWorkspaces = async () => {
    const store = this.runtime.requireStore();
    const bundle = requireValue(useVault.getState().bundle);
    await publishPendingWorkspaceName(store, bundle, this.runtime.keys, this.workspaceScope(store));
    return api.v1.workspaces.list();
  };
  private async resolveWorkspaceList(remote: boolean, cached: Workspace[], received?: Workspace[]) {
    if (!remote) return preservePendingWorkspaces(cached, useVault.getState().workspaces);
    return reconcileWorkspaces(received ?? (await this.fetchWorkspaces()), cached);
  }
  private isOpenWorkspaceScope(epoch: number, accountEpoch: number, sessionEpoch: number) {
    return (
      this.actions().isOpenGeneration(epoch) &&
      accountEpoch === this.runtime.accountGeneration &&
      sessionEpoch === this.runtime.sessionGeneration
    );
  }

  private async applyLoadedState(params: {
    store: LocalStore;
    state: Awaited<ReturnType<VaultWorkspaces["workspaceState"]>>;
    list: Workspace[];
    cached: Workspace[];
    history?: ReturnType<typeof fetchKeyHistory>;
    currentKeys: Unlocked;
    isCurrent: () => boolean;
    verified: Map<string, VerifiedWorkspaceCheckpoint>;
    expected?: WorkspaceCheckpoint;
  }) {
    const { store, state, list, cached, history, currentKeys, isCurrent, verified, expected } = params;
    if (!isCurrent()) return false;
    if (expected) {
      const accepted = verified.get(expected.workspaceId)?.next;
      const ready = state.workspaces.some((workspace) => workspace.id === expected.workspaceId && !workspace.keyPending);
      if (!accepted || !ready || (await workspaceCheckpointDigest(accepted)) !== (await workspaceCheckpointDigest(expected))) {
        throw new Error("共有鍵の確定応答を検証できません");
      }
    }
    await persistRemoteWorkspaces(store, state.workspaces, { list, cached, history, isCurrent, verified });
    if (!isCurrent()) return false;
    await this.flushBeforeAccessChange(state);
    if (!isCurrent()) return false;
    this.resetPagesForWorkspace(state);
    this.runtime.keys = currentKeys;
    set(state);
    return true;
  }

  loadWorkspaces = async (remote = false, received?: Workspace[], expected?: WorkspaceCheckpoint) => {
    const store = this.runtime.requireStore();
    const { accountGeneration, sessionGeneration } = this.runtime;
    const { bundle, session } = useVault.getState();
    if (!bundle) return;
    const cached = await this.cachedWorkspaces(store);
    const resolved = await this.resolveWorkspaceList(remote, cached, received);
    const epoch = this.runtime.generation; // Pending imports must not repopulate the live key map after locking.
    const isCurrent = () => this.isOpenWorkspaceScope(epoch, accountGeneration, sessionGeneration);
    if (!isCurrent()) return;
    const currentKeys = new Map(this.runtime.keys);
    const history = remote
      ? fetchKeyHistory(store, { kind: "workspace", page: api.v1.workspaces.history })
      : undefined;
    const verified = new Map<string, VerifiedWorkspaceCheckpoint>();
    let committed = false;
    try {
      const list = remote
        ? await claimPendingWorkspaceGrants({
            sessionDeviceId: workspaceGrantSessionDeviceId(session),
            store,
            bundle,
            keys: currentKeys,
            list: resolved,
            cached,
            isCurrent,
            verified,
          })
        : resolved;
      if (!isCurrent()) return;
      const state = await this.workspaceState(bundle, currentKeys, list, {
        cached,
        store,
        load: history?.load,
      });
      committed = await this.applyLoadedState({
        store,
        state,
        list,
        cached,
        history,
        currentKeys,
        isCurrent,
        verified,
        expected,
      });
    } finally {
      if (!committed) currentKeys.clear();
    }
  };
  private async flushBeforeAccessChange(state: Parameters<typeof isWorkspaceReadOnly>[0]) {
    const current = useVault.getState();
    if (!current.workspaceId) return;
    const version = (scope: typeof state) =>
      scope.workspaces.find((w) => w.id === scope.workspaceId)?.keyVersion ?? 1;
    if (
      current.workspaceId === state.workspaceId &&
      isWorkspaceReadOnly(current) === isWorkspaceReadOnly(state) &&
      version(current) === version(state)
    ) {
      return;
    }
    window.dispatchEvent(new Event("veylo:flush"));
    // Revocation interrupts unrelated operations such as reordering. Only wait for
    // edits that need to reach the old workspace's encrypted outbox.
    if (current.workspaceId === state.workspaceId) {
      await this.runtime.drainStorageWork();
      return;
    }
    while (this.runtime.pendingPageSave) {
      await this.runtime.pendingPageSave.catch(() => {});
      window.dispatchEvent(new Event("veylo:flush"));
    }
  }
  private resetPagesForWorkspace(state: Parameters<typeof isWorkspaceReadOnly>[0]) {
    const current = useVault.getState();
    if (current.workspaceId !== state.workspaceId) {
      const unsaved = this.runtime.dirtyPages.size;
      this.runtime.generation++;
      this.actions().clearPages();
      set({
        items: [],
        selected: null,
        ...(unsaved
          ? { error: "共有が解除され、端末に保存できなかった変更は破棄されました。" }
          : {}),
      });
      return;
    }
    if (
      isWorkspaceReadOnly(current) === isWorkspaceReadOnly(state) ||
      this.runtime.dirtyPages.size
    ) {
      return;
    }
    this.runtime.generation++;
    this.actions().clearPages(false);
    set({ items: [] });
  }
  workspaceState = async (
    bundle: KeyBundle,
    currentKeys: Unlocked,
    list: Workspace[],
    options: { cached?: Workspace[]; store?: LocalStore; load?: WorkspaceHistoryReader } = {},
  ) => {
    const cached = options.cached ?? [];
    const store = options.store ?? this.runtime.requireStore();
    const personal = ensurePersonalWorkspace(bundle, list);
    const { workspaces, namesFailed } = await unlockAndNameWorkspaces({
      bundle,
      currentKeys,
      list,
      cached,
      loadHistory: options.load ?? readKeyHistory(store),
    });
    const selected =
      useVault.getState().workspaceId ?? (await store.meta.get("workspaceId"))?.value;
    return {
      workspaces,
      workspaceId: workspaces.find((w) => w.id === selected)?.id ?? personal.id,
      ...(namesFailed
        ? { error: "一部のワークスペース名を復号できません。所有者に確認してください" }
        : {}),
    };
  };
  private async activateWorkspace(store: LocalStore, id: string) {
    if (!useVault.getState().workspaces.some((w) => w.id === id)) {
      throw new Error("ワークスペースが見つかりません");
    }
    const switched = id !== useVault.getState().workspaceId;
    if (switched) this.actions().resetSyncQueue();
    this.runtime.generation++;
    this.actions().clearPages(switched);
    set({
      workspaceId: id,
      items: [],
      selected: null,
      error: "",
      syncStatus: "この端末に保存",
    });
    await store.meta.put({ key: "workspaceId", value: id });
    if (this.runtime.keys.has(id)) await this.actions().refresh();
    return switched;
  }
  private syncAfterWorkspaceUpdate(switched: boolean, returnedId: string | undefined) {
    if (!this.runtime.socket) this.actions().syncInBackground();
    else if (this.actions().hasPendingSync()) this.actions().syncInBackground({ work: {} });
    else if (returnedId && !switched) this.actions().syncInBackground({ work: { push: true } });
  }
  updateWorkspaces = async (action: () => Promise<string | void>) => {
    if (this.runtime.changingWorkspace || useVault.getState().phase !== "open") {
      throw new Error("ワークスペースの処理中です。保管庫を解除してから操作してください");
    }
    const store = this.runtime.requireStore();
    const accountEpoch = this.runtime.accountGeneration;
    this.runtime.changingWorkspace = true;
    let switched = false;
    let returnedId: string | undefined;
    try {
      window.dispatchEvent(new Event("veylo:flush"));
      await this.runtime.writes;
      await this.runtime.syncDone?.catch(this.actions().reportSyncFailure);
      if (useVault.getState().phase !== "open" || accountEpoch !== this.runtime.accountGeneration) {
        throw new Error("保管庫はロックされています");
      }
      const id = await action();
      await this.loadWorkspaces();
      await this.runtime.writes;
      this.actions().assertSaved();
      if (id) {
        returnedId = id;
        switched = await this.activateWorkspace(store, id);
      }
    } finally {
      this.runtime.changingWorkspace = false;
    }
    this.syncAfterWorkspaceUpdate(switched, returnedId);
  };
  switchWorkspace = async (id: string) => {
    await this.updateWorkspaces(async () => id);
  };
  requireWorkspaceCloud = () => {
    const state = useVault.getState();
    if (state.phase !== "open") throw new Error("保管庫を解除してください");
    if (!navigator.onLine) throw new Error("オンラインに戻ってから操作してください");
    if (!state.session) throw new Error("パスキーでログインしてください");
    if (!state.session.approved) throw new Error("別の承認済み端末でこの端末を承認してください");
    if (state.pendingKeys) throw new Error("クラウドの鍵で保管庫を解除してから操作してください");
  };
  private workspaceScope(store: LocalStore) {
    const { lockGeneration, sessionGeneration } = this.runtime;
    return () => {
      this.actions().assertNotLocked(lockGeneration);
      if (this.runtime.store !== store || this.runtime.sessionGeneration !== sessionGeneration) {
        throw new Error("クラウドセッションが切り替わりました");
      }
      this.requireWorkspaceCloud();
    };
  }
  createWorkspace = async (name: string) => {
    this.requireWorkspaceCloud();
    await this.updateWorkspaces(async () => {
      const store = this.runtime.requireStore();
      const assertScope = this.workspaceScope(store);
      const workspace = await newWorkspace(
        requireValue(useVault.getState().bundle),
        this.runtime.keys,
        v.parse(workspaceNameSchema, name),
      );
      const remote = await publishWorkspace(workspace, assertScope, () =>
        api.v1.workspaces.create(workspace),
      );
      if (remote) await this.loadWorkspaces(true, remote);
      else await rememberWorkspace(store, workspace, assertScope);
      return workspace.id;
    });
  };
  renameWorkspace = async (name: string) => {
    await this.updateWorkspaces(async () => {
      const store = this.runtime.requireStore();
      const state = useVault.getState();
      const workspace = state.workspaces.find((w) => w.id === state.workspaceId);
      if (!workspace || workspace.ownerId !== state.bundle?.id) {
        throw new Error("名前を変更できるのは所有者だけです");
      }
      if (workspace.access) this.requireWorkspaceCloud();
      await saveWorkspaceName(store, {
        workspace,
        bundle: requireValue(state.bundle),
        keys: this.runtime.keys,
        name,
        publish: Boolean(
          workspace.access || (state.session?.approved && !state.pendingKeys && navigator.onLine),
        ),
        assertScope: this.workspaceScope(store),
      });
    });
  };
  inviteToWorkspace = async (role: WorkspaceRole = "editor") => {
    this.requireWorkspaceCloud();
    const state = useVault.getState();
    const workspace = state.workspaces.find((w) => w.id === state.workspaceId);
    if (!workspace?.access || workspace.ownerId !== requireValue(state.bundle).id) {
      throw new Error("追加ワークスペースの所有者だけが招待できます");
    }
    return publishWorkspaceInvitation(
      requireValue(state.bundle),
      this.runtime.keys,
      workspace,
      role,
    );
  };
  private async rotateMembers(workspaceId: string, removedMembershipIds: string[], approval?: WorkspaceRosterApproval) {
    this.requireWorkspaceCloud();
    await this.updateWorkspaces(async () => {
      const store = this.runtime.requireStore();
      const state = useVault.getState();
      const workspace = requireValue(state.workspaces.find((w) => w.id === workspaceId));
      const publication = await rotateSharedWorkspace({
        store,
        bundle: requireValue(state.bundle),
        keys: this.runtime.keys,
        workspace,
        sessionDeviceId: state.session?.deviceId,
        removedMembershipIds,
        approval,
        assertScope: this.workspaceScope(store),
      }).catch(async (error: unknown) => {
        if (isApiErrorCode(error, "KEY_CONFLICT", 409)) await this.loadWorkspaces(true);
        throw error;
      });
      await this.loadWorkspaces(true, publication.remote, publication.checkpoint);
      return workspace.id;
    });
  }
  previewWorkspaceRosterChange = async (workspaceId: string) => {
    this.requireWorkspaceCloud();
    const store = this.runtime.requireStore();
    const state = useVault.getState();
    const workspace = requireValue(state.workspaces.find((w) => w.id === workspaceId));
    if (workspace.ownerId !== state.bundle?.id) throw new Error("所有者だけが参加資格を変更できます");
    return previewWorkspaceRosterChange(store, workspace, state.session?.deviceId, this.workspaceScope(store));
  };
  rotateWorkspaceKeys = (workspaceId: string, approval?: WorkspaceRosterApproval) =>
    this.rotateMembers(workspaceId, approval?.removedIds ?? [], approval);
  removeWorkspaceMembers = (workspaceId: string, memberIds: string[]) =>
    this.rotateMembers(workspaceId, memberIds);
  stopSharing = async () => {
    this.requireWorkspaceCloud();
    await this.updateWorkspaces(async () => {
      const store = this.runtime.requireStore();
      const state = useVault.getState();
      const workspace = state.workspaces.find((w) => w.id === state.workspaceId);
      const publication = await stopSharedWorkspace({
        store,
        bundle: requireValue(state.bundle),
        keys: this.runtime.keys,
        workspace,
        sessionDeviceId: state.session?.deviceId,
        assertScope: this.workspaceScope(store),
      });
      await this.loadWorkspaces(true, publication.remote, publication.checkpoint);
      return requireValue(workspace).id;
    });
  };
  leaveWorkspace = async (workspaceId: string, membershipId: string) => {
    this.requireWorkspaceCloud();
    await this.updateWorkspaces(async () => {
      const store = this.runtime.requireStore();
      const assertScope = this.workspaceScope(store);
      const state = useVault.getState();
      if (state.workspaceId !== workspaceId) {
        throw new Error("ワークスペースの参加状態が変わりました");
      }
      const list = await departSharedWorkspace({
        store,
        bundleId: requireValue(state.bundle).id,
        sessionUserId: state.session?.userId,
        workspace: state.workspaces.find((w) => w.id === workspaceId),
        workspaceId,
        membershipId,
        assertSaved: this.actions().assertSaved,
        reauthenticate,
        assertScope,
      });
      await this.loadWorkspaces(true, list);
      assertScope();
      return requireValue(this.actions().personalVault()).id;
    });
  };
  joinWorkspace = async (code: string) => {
    this.requireWorkspaceCloud();
    const invitation = parseWorkspaceInvitation(code);
    if (!invitation) throw new Error("招待リンクまたはコードが不正です");
    await this.updateWorkspaces(async () => {
      const store = this.runtime.requireStore();
      const assertScope = this.workspaceScope(store);
      const { candidate, remote, history } = await joinInvitedWorkspace({
        invitation,
        store,
        assertScope,
        bundle: requireValue(useVault.getState().bundle),
        keys: this.runtime.keys,
        joined: (id) => useVault.getState().workspaces.some((workspace) => workspace.id === id),
      });
      if (remote) await this.loadWorkspaces(true, remote);
      else await rememberWorkspace(store, candidate, assertScope, history);
      return candidate.id;
    });
  };
}

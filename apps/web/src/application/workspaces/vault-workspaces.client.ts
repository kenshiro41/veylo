import * as v from "valibot";
import { reauthenticate } from "@/application/account/passkeys.client";
import { type VaultActions } from "@/application/vault-actions.client";
import { type VaultRuntime, useVault, isWorkspaceReadOnly } from "@/application/vault-state.client";
import { parseWorkspaceInvitation } from "@/application/workspaces/workspace-invitation.client";
import { api } from "@veylo/api-client";
import {
  type Unlocked,
  itemKey,
  newWorkspace,
  rotateWorkspace,
  unlockWorkspaces,
  encryptWorkspaceName,
  decryptWorkspaceName,
  previousWorkspaceNameKeys,
  workspaceKeyBytes,
  wrapWorkspaceKey,
  encryptWorkspaceInvitation,
  openWorkspaceInvitation,
  encode,
} from "@veylo/crypto";
import {
  type KeyBundle,
  requireValue,
  workspaceSchema,
  workspaceNameSchema,
  type Workspace,
  type WorkspaceRole,
} from "@veylo/shared";
import { type LocalStore } from "@veylo/storage";
import {
  persistRemoteWorkspaces,
  publishPendingWorkspaceName,
  publishWorkspace,
  reconcileWorkspaces,
  rememberWorkspace,
  workspaceNameVersion,
} from "./workspace-publication.client";
const set = useVault.setState;
export class VaultWorkspaces {
  constructor(
    private runtime: VaultRuntime,
    private actions: () => VaultActions,
  ) {}
  cachedWorkspaces = async (store = this.runtime.requireStore()) => {
    return v.parse(v.array(workspaceSchema), (await store.meta.get("workspaces"))?.value ?? []);
  };
  fetchWorkspaces = async () => {
    const store = this.runtime.requireStore();
    const bundle = requireValue(useVault.getState().bundle);
    await publishPendingWorkspaceName(store, bundle, this.runtime.keys, this.workspaceScope(store));
    return api.v1.workspaces.list();
  };
  private async resolveWorkspaceList(remote: boolean, cached: Workspace[], received?: Workspace[]) {
    if (!remote) return cached;
    return reconcileWorkspaces(received ?? (await this.fetchWorkspaces()), cached);
  }
  private isOpenWorkspaceScope(epoch: number, accountEpoch: number, sessionEpoch: number) {
    return (
      this.actions().isOpenGeneration(epoch) &&
      accountEpoch === this.runtime.accountGeneration &&
      sessionEpoch === this.runtime.sessionGeneration
    );
  }

  loadWorkspaces = async (remote = false, received?: Workspace[]) => {
    const store = this.runtime.requireStore();
    const { accountGeneration, sessionGeneration } = this.runtime;
    const bundle = useVault.getState().bundle;
    if (!bundle) return;
    const cached = await this.cachedWorkspaces(store);
    const list = await this.resolveWorkspaceList(remote, cached, received);
    if (
      useVault.getState().phase !== "open" ||
      accountGeneration !== this.runtime.accountGeneration
    )
      return;
    const epoch = this.runtime.generation; // Pending imports must not repopulate the live key map after locking.
    const currentKeys = new Map(this.runtime.keys);
    let committed = false;
    try {
      const state = await this.workspaceState(bundle, currentKeys, list, { cached, store });
      if (!this.isOpenWorkspaceScope(epoch, accountGeneration, sessionGeneration)) return;
      if (remote) await persistRemoteWorkspaces(store, state.workspaces, list);
      if (!this.isOpenWorkspaceScope(epoch, accountGeneration, sessionGeneration)) return;
      await this.flushBeforeRoleChange(state);
      if (!this.isOpenWorkspaceScope(epoch, accountGeneration, sessionGeneration)) return;
      this.resetPagesForWorkspace(state);
      this.runtime.keys = currentKeys;
      committed = true;
      set(state);
    } finally {
      if (!committed) currentKeys.clear();
    }
  };
  private async flushBeforeRoleChange(state: Parameters<typeof isWorkspaceReadOnly>[0]) {
    const current = useVault.getState();
    if (
      current.workspaceId !== state.workspaceId ||
      isWorkspaceReadOnly(current) === isWorkspaceReadOnly(state)
    )
      return;
    window.dispatchEvent(new Event("veylo:flush"));
    await this.runtime.writes.catch(this.actions().report);
  }
  private resetPagesForWorkspace(state: Parameters<typeof isWorkspaceReadOnly>[0]) {
    const current = useVault.getState();
    if (current.workspaceId !== state.workspaceId) {
      this.runtime.generation++;
      this.actions().clearPages();
      set({ items: [], selected: null });
      return;
    }
    if (isWorkspaceReadOnly(current) === isWorkspaceReadOnly(state) || this.runtime.dirtyPages.size)
      return;
    this.runtime.generation++;
    this.actions().clearPages(false);
    set({ items: [] });
  }
  private async decryptWorkspaceEntry(params: {
    w: Workspace;
    bundle: KeyBundle;
    currentKeys: Unlocked;
    cached: Workspace[];
    names: { failed: boolean };
  }) {
    const { w, bundle, currentKeys, cached, names } = params;
    const previousKeys = previousWorkspaceNameKeys(currentKeys, bundle, w);
    const previous = cached.find((c) => c.id === w.id && c.ownerId === w.ownerId);
    for (const candidate of previous ? [w, { ...w, metadata: previous.metadata }] : [w]) {
      try {
        const name = await decryptWorkspaceName(
          requireValue(currentKeys.get(w.id)),
          candidate,
          previousKeys,
        );
        return { ...candidate, name };
      } catch {
        names.failed = true;
      }
    }
    return { ...w, name: "名前を復号できないワークスペース" };
  }

  private ensurePersonalWorkspace(bundle: KeyBundle, list: Workspace[]) {
    const personal = requireValue(bundle.vaults.find((vault) => vault.kind === "notes"));
    if (!list.some((w) => w.id === personal.id))
      list.unshift({ id: personal.id, ownerId: bundle.id, metadata: null });
    if (list.some((w) => !w.access && (w.id !== personal.id || w.ownerId !== bundle.id)))
      throw new Error("ワークスペースの識別情報が不正です");
    return personal;
  }

  workspaceState = async (
    bundle: KeyBundle,
    currentKeys: Unlocked,
    list: Workspace[],
    options: { cached?: Workspace[]; store?: LocalStore } = {},
  ) => {
    const cached = options.cached ?? [];
    const store = options.store ?? this.runtime.requireStore();
    const personal = this.ensurePersonalWorkspace(bundle, list);
    await unlockWorkspaces(currentKeys, bundle, list);
    const names = { failed: false };
    const workspaces = await Promise.all(
      list
        .filter((w) => !w.revoked)
        .map((w) => this.decryptWorkspaceEntry({ w, bundle, currentKeys, cached, names })),
    );
    const selected =
      useVault.getState().workspaceId ?? (await store.meta.get("workspaceId"))?.value;
    return {
      workspaces,
      workspaceId: workspaces.find((w) => w.id === selected)?.id ?? personal.id,
      ...(names.failed
        ? { error: "一部のワークスペース名を復号できません。所有者に確認してください" }
        : {}),
    };
  };
  private async activateWorkspace(store: LocalStore, id: string) {
    if (!useVault.getState().workspaces.some((w) => w.id === id))
      throw new Error("ワークスペースが見つかりません");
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
    await this.actions().refresh();
    return switched;
  }
  private syncAfterWorkspaceUpdate(switched: boolean, returnedId: string | undefined) {
    if (!this.runtime.socket) this.actions().syncInBackground();
    else if (this.actions().hasPendingSync()) this.actions().syncInBackground({ work: {} });
    else if (returnedId && !switched) this.actions().syncInBackground({ work: { push: true } });
  }
  updateWorkspaces = async (action: () => Promise<string | void>) => {
    if (this.runtime.changingWorkspace || useVault.getState().phase !== "open")
      throw new Error("ワークスペースの処理中です。保管庫を解除してから操作してください");
    const store = this.runtime.requireStore();
    const accountEpoch = this.runtime.accountGeneration;
    this.runtime.changingWorkspace = true;
    let switched = false;
    let returnedId: string | undefined;
    try {
      window.dispatchEvent(new Event("veylo:flush"));
      await this.runtime.writes;
      await this.runtime.syncDone?.catch(this.actions().reportSyncFailure);
      if (useVault.getState().phase !== "open" || accountEpoch !== this.runtime.accountGeneration)
        throw new Error("保管庫はロックされています");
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
      if (this.runtime.store !== store || this.runtime.sessionGeneration !== sessionGeneration)
        throw new Error("クラウドセッションが切り替わりました");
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
      else
        await rememberWorkspace(store, workspace, await this.cachedWorkspaces(store), assertScope);
      return workspace.id;
    });
  };
  renameWorkspace = async (name: string) => {
    await this.updateWorkspaces(async () => {
      const store = this.runtime.requireStore();
      const state = useVault.getState();
      const workspace = state.workspaces.find((w) => w.id === state.workspaceId);
      if (!workspace || workspace.ownerId !== state.bundle?.id)
        throw new Error("名前を変更できるのは所有者だけです");
      const assertScope = this.workspaceScope(store);
      const keyVersion = workspaceNameVersion(requireValue(state.bundle), workspace);
      const metadata = await encryptWorkspaceName(
        itemKey(this.runtime.keys, { vaultId: workspace.id, keyVersion }),
        workspace.id,
        name,
      );
      const encrypted = {
        ...v.parse(workspaceSchema, workspace),
        metadata,
      };
      if (workspace.access || (state.session?.approved && !state.pendingKeys && navigator.onLine)) {
        assertScope();
        await api.v1.workspaces.update(workspace.id, { metadata, keyVersion });
        assertScope();
        if (!workspace.access) await store.meta.delete("workspaceNamePending");
      } else await store.meta.put({ key: "workspaceNamePending", value: encrypted });
      const list = await this.cachedWorkspaces(store);
      await store.meta.put({
        key: "workspaces",
        value: [...list.filter((w) => w.id !== workspace.id), encrypted],
      });
    });
  };
  inviteToWorkspace = async (role: WorkspaceRole = "editor") => {
    this.requireWorkspaceCloud();
    const state = useVault.getState();
    const workspace = state.workspaces.find((w) => w.id === state.workspaceId);
    if (!workspace?.access || workspace.ownerId !== requireValue(state.bundle).id)
      throw new Error("追加ワークスペースの所有者だけが招待できます");
    const id = crypto.randomUUID();
    const token = encode(crypto.getRandomValues(new Uint8Array(32)));
    const secret = encode(crypto.getRandomValues(new Uint8Array(32)));
    const raw = await workspaceKeyBytes(this.runtime.keys, requireValue(state.bundle), workspace);
    try {
      const encryptedKey = await encryptWorkspaceInvitation(raw, workspace.id, id, secret);
      await api.v1.workspaces.invitations.create(workspace.id, {
        id,
        token,
        encryptedKey,
        keyVersion: workspace.keyVersion ?? 1,
        role,
      });
      return `${id}.${token}.${secret}`;
    } finally {
      raw.fill(0);
    }
  };
  stopSharing = async () => {
    this.requireWorkspaceCloud();
    await this.updateWorkspaces(async () => {
      const store = this.runtime.requireStore();
      const assertScope = this.workspaceScope(store);
      const state = useVault.getState();
      const workspace = state.workspaces.find((w) => w.id === state.workspaceId);
      if (!workspace?.access || workspace.ownerId !== requireValue(state.bundle).id)
        throw new Error("共有を停止できるのは所有者だけです");
      const next = await rotateWorkspace(requireValue(state.bundle), this.runtime.keys, workspace);
      assertScope();
      await reauthenticate(store);
      const remote = await publishWorkspace(next, assertScope, () =>
        api.v1.workspaces.stopSharing(workspace.id, {
          access: next.access,
          metadata: next.metadata,
          baseVersion: workspace.keyVersion ?? 1,
        }),
      );
      await this.loadWorkspaces(true, remote);
      return workspace.id;
    });
  };
  joinWorkspace = async (code: string) => {
    this.requireWorkspaceCloud();
    const invitation = parseWorkspaceInvitation(code);
    if (!invitation) throw new Error("招待リンクまたはコードが不正です");
    const { id, token, secret } = invitation;
    await this.updateWorkspaces(async () => {
      const store = this.runtime.requireStore();
      const assertScope = this.workspaceScope(store);
      const preview = await api.v1.workspaces.invitations.preview({ id, token });
      assertScope();
      const workspace = v.parse(workspaceSchema, preview);
      if (workspace.ownerId === requireValue(useVault.getState().bundle).id)
        throw new Error(
          "これはあなたが所有するワークスペースの招待リンクです。別端末で開く場合は「パスキーで開く」からログインしてください",
        );
      if (useVault.getState().workspaces.some((w) => w.id === workspace.id))
        throw new Error("このワークスペースには既に参加しています");
      const raw = await openWorkspaceInvitation(preview.encryptedKey, workspace.id, id, secret);
      try {
        const access = await wrapWorkspaceKey(
          requireValue(useVault.getState().bundle),
          this.runtime.keys,
          workspace.id,
          raw,
        );
        const candidate = { ...workspace, access };
        const candidateKeys = new Map(this.runtime.keys);
        try {
          await unlockWorkspaces(candidateKeys, requireValue(useVault.getState().bundle), [
            candidate,
          ]);
          await decryptWorkspaceName(requireValue(candidateKeys.get(workspace.id)), candidate);
        } finally {
          candidateKeys.clear();
        }
        const remote = await publishWorkspace(candidate, assertScope, () =>
          api.v1.workspaces.join({ id, token, access, keyVersion: preview.keyVersion }),
        );
        if (remote) await this.loadWorkspaces(true, remote);
        else
          await rememberWorkspace(
            store,
            candidate,
            await this.cachedWorkspaces(store),
            assertScope,
          );
        return workspace.id;
      } finally {
        raw.fill(0);
      }
    });
  };
}

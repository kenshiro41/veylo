import { type VaultRuntime, db, useVault, isWorkspaceReadOnly } from "./vault-state.client";
import { type VaultActions } from "./vault-actions.client";
import {
  type Unlocked,
  itemKey,
  newWorkspace,
  rotateWorkspace,
  unlockWorkspaces,
  encryptWorkspaceName,
  decryptWorkspaceName,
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
  envelopeSchema,
  type Workspace,
  type WorkspaceRole,
} from "@veylo/shared";
import { request } from "@veylo/api-client";
import { reauthenticate } from "./passkeys.client";
import { parseWorkspaceInvitation } from "./workspace-invitation.client";
const set = useVault.setState;
export class VaultWorkspaces {
  constructor(
    private runtime: VaultRuntime,
    private actions: () => VaultActions,
  ) {}
  cachedWorkspaces = async () => {
    return workspaceSchema.array().parse((await db.meta.get("workspaces"))?.value ?? []);
  };
  fetchWorkspaces = async () => {
    const pending = workspaceSchema
      .optional()
      .parse((await db.meta.get("workspaceNamePending"))?.value);
    if (pending) {
      await request(`/workspaces/${pending.id}`, { metadata: pending.metadata }, "PUT");
      await db.meta.delete("workspaceNamePending");
    }
    return workspaceSchema.array().parse(await request("/workspaces"));
  };
  private reconcileWorkspaces(list: Workspace[], cached: Workspace[]) {
    for (const workspace of list) {
      const previous = cached.find((w) => w.id === workspace.id);
      if ((workspace.keyVersion ?? 1) < (previous?.keyVersion ?? 1))
        throw new Error("鍵バージョンの巻き戻しを検出しました");
    }
    const active = new Set(list.map((w) => w.id));
    return [
      ...list,
      ...cached.filter((w) => w.access && !active.has(w.id)).map((w) => ({ ...w, revoked: true })),
    ];
  }
  loadWorkspaces = async (remote = false, received?: Workspace[]) => {
    const bundle = useVault.getState().bundle;
    if (!bundle) return;
    const cached = await this.cachedWorkspaces();
    const list = remote
      ? this.reconcileWorkspaces(received ?? (await this.fetchWorkspaces()), cached)
      : cached;
    if (useVault.getState().phase !== "open") return;
    const epoch = this.runtime.generation; // Pending imports must not repopulate the live key map after locking.
    const currentKeys = new Map(this.runtime.keys);
    const state = await this.workspaceState(bundle, currentKeys, list, cached);
    if (!this.actions().isOpenGeneration(epoch)) return;
    if (remote)
      await db.meta.put({
        key: "workspaces",
        value: workspaceSchema
          .array()
          .parse([...state.workspaces, ...list.filter((w) => w.revoked)]),
      });
    if (!this.actions().isOpenGeneration(epoch)) return;
    await this.flushBeforeRoleChange(state);
    if (!this.actions().isOpenGeneration(epoch)) return;
    this.resetPagesForWorkspace(state);
    this.runtime.keys = currentKeys;
    set(state);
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
  workspaceState = async (
    bundle: KeyBundle,
    currentKeys: Unlocked,
    list: Workspace[],
    cached: Workspace[] = [],
  ) => {
    const personal = requireValue(bundle.vaults.find((v) => v.kind === "notes"));
    if (!list.some((w) => w.id === personal.id))
      list.unshift({ id: personal.id, ownerId: bundle.id, metadata: null });
    if (list.some((w) => !w.access && (w.id !== personal.id || w.ownerId !== bundle.id)))
      throw new Error("ワークスペースの識別情報が不正です");
    await unlockWorkspaces(currentKeys, bundle, list);
    const names = { failed: false };
    const workspaces = await Promise.all(
      list
        .filter((w) => !w.revoked)
        .map(async (w) => {
          const previousKeys =
            bundle.vaults
              .find((v) => v.id === w.id)
              ?.previous.map((v) => itemKey(currentKeys, { vaultId: w.id, ...v })) ?? [];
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
        }),
    );
    const selected = useVault.getState().workspaceId ?? (await db.meta.get("workspaceId"))?.value;
    return {
      workspaces,
      workspaceId: workspaces.find((w) => w.id === selected)?.id ?? personal.id,
      ...(names.failed
        ? { error: "一部のワークスペース名を復号できません。所有者に確認してください" }
        : {}),
    };
  };
  updateWorkspaces = async (action: () => Promise<string | void>) => {
    if (this.runtime.changingWorkspace || useVault.getState().phase !== "open")
      throw new Error("ワークスペースの処理中です。保管庫を解除してから操作してください");
    this.runtime.changingWorkspace = true;
    try {
      window.dispatchEvent(new Event("veylo:flush"));
      await this.runtime.writes;
      await this.runtime.syncDone?.catch(this.actions().reportSyncFailure);
      if (useVault.getState().phase !== "open") throw new Error("保管庫はロックされています");
      const id = await action();
      await this.loadWorkspaces();
      await this.runtime.writes;
      this.actions().assertSaved();
      if (id) {
        if (!useVault.getState().workspaces.some((w) => w.id === id))
          throw new Error("ワークスペースが見つかりません");
        this.runtime.generation++;
        this.actions().clearPages(id !== useVault.getState().workspaceId);
        set({
          workspaceId: id,
          items: [],
          selected: null,
          error: "",
          syncStatus: "この端末に保存",
        });
        await db.meta.put({ key: "workspaceId", value: id });
        await this.actions().refresh();
      }
    } finally {
      this.runtime.changingWorkspace = false;
    }
    this.actions().syncInBackground();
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
  createWorkspace = async (name: string) => {
    this.requireWorkspaceCloud();
    await this.updateWorkspaces(async () => {
      this.requireWorkspaceCloud();
      const epoch = this.runtime.lockGeneration;
      const workspace = await newWorkspace(
        requireValue(useVault.getState().bundle),
        this.runtime.keys,
        workspaceNameSchema.parse(name),
      );
      this.actions().assertNotLocked(epoch);
      await request("/workspaces", workspace);
      await db.meta.put({
        key: "workspaces",
        value: [...(await this.cachedWorkspaces()), workspace],
      });
      return workspace.id;
    });
  };
  renameWorkspace = async (name: string) => {
    await this.updateWorkspaces(async () => {
      const state = useVault.getState();
      const workspace = state.workspaces.find((w) => w.id === state.workspaceId);
      if (!workspace || workspace.ownerId !== state.bundle?.id)
        throw new Error("名前を変更できるのは所有者だけです");
      if (workspace.access) this.requireWorkspaceCloud();
      const encrypted = {
        ...workspaceSchema.parse(workspace),
        metadata: await encryptWorkspaceName(
          requireValue(this.runtime.keys.get(workspace.id)),
          workspace.id,
          name,
        ),
      };
      if (state.session?.approved && !state.pendingKeys && navigator.onLine)
        await request(`/workspaces/${workspace.id}`, { metadata: encrypted.metadata }, "PUT");
      else await db.meta.put({ key: "workspaceNamePending", value: encrypted });
      const list = await this.cachedWorkspaces();
      await db.meta.put({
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
      await request(`/workspaces/${workspace.id}/invitations`, {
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
      const state = useVault.getState();
      const workspace = state.workspaces.find((w) => w.id === state.workspaceId);
      if (!workspace?.access || workspace.ownerId !== requireValue(state.bundle).id)
        throw new Error("共有を停止できるのは所有者だけです");
      const next = await rotateWorkspace(requireValue(state.bundle), this.runtime.keys, workspace);
      await reauthenticate();
      await request(`/workspaces/${workspace.id}/stop-sharing`, {
        access: next.access,
        metadata: next.metadata,
        baseVersion: workspace.keyVersion ?? 1,
      });
      await this.loadWorkspaces(true);
      return workspace.id;
    });
  };
  joinWorkspace = async (code: string) => {
    this.requireWorkspaceCloud();
    const invitation = parseWorkspaceInvitation(code);
    if (!invitation) throw new Error("招待リンクまたはコードが不正です");
    const { id, token, secret } = invitation;
    await this.updateWorkspaces(async () => {
      const epoch = this.runtime.lockGeneration;
      const preview = workspaceSchema
        .extend({ encryptedKey: envelopeSchema })
        .parse(await request("/workspaces/invitations/preview", { id, token }));
      const workspace = workspaceSchema.parse(preview);
      if (useVault.getState().workspaces.some((w) => w.id === workspace.id))
        throw new Error("このワークスペースには既に参加しています");
      const raw = await openWorkspaceInvitation(
        envelopeSchema.parse(preview.encryptedKey),
        workspace.id,
        id,
        secret,
      );
      try {
        const access = await wrapWorkspaceKey(
          requireValue(useVault.getState().bundle),
          this.runtime.keys,
          workspace.id,
          raw,
        );
        const candidate = { ...workspace, access };
        const candidateKeys = new Map(this.runtime.keys);
        await unlockWorkspaces(candidateKeys, requireValue(useVault.getState().bundle), [
          candidate,
        ]);
        await decryptWorkspaceName(requireValue(candidateKeys.get(workspace.id)), candidate);
        this.actions().assertNotLocked(epoch);
        await request("/workspaces/join", { id, token, access });
        await db.meta.put({
          key: "workspaces",
          value: [
            ...(await this.cachedWorkspaces()).filter((w) => w.id !== candidate.id),
            candidate,
          ],
        });
        return workspace.id;
      } finally {
        raw.fill(0);
      }
    });
  };
}

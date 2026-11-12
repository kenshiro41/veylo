import { create } from "zustand";
import { LocalStore } from "@veylo/storage";
import {
  setup,
  unlock,
  encryptItem,
  decryptItem,
  itemKey,
  changePassword,
  rotateVault,
  createBackup,
  verifyBackup,
  encryptAttachment,
  decryptAttachment,
  newWorkspace,
  unlockWorkspaces,
  encryptWorkspaceName,
  decryptWorkspaceName,
  workspaceKeyBytes,
  wrapWorkspaceKey,
  encryptWorkspaceInvitation,
  openWorkspaceInvitation,
  encode,
  type Unlocked,
} from "@veylo/crypto";
import { createItem, itemSchema, assertParent, reorderPages, type Item } from "@veylo/core";
import {
  keyBundleSchema,
  attachmentSchema,
  workspaceSchema,
  workspaceNameSchema,
  envelopeSchema,
  idSchema,
  pullSchema,
  type KeyBundle,
  type Attachment,
  type EncryptedItem,
  type SyncEvent,
  type Workspace,
} from "@veylo/shared";
import { synchronize } from "@veylo/sync";
import { api, request, ApiError } from "@veylo/api-client";
import { PageSocket } from "./page-socket.client";
import type { PageDocument } from "./page-crdt.client";
import { startRegistration, startAuthentication } from "@simplewebauthn/browser";
import type { NotionImport } from "./notion-import.client";

export const db = new LocalStore();
let keys: Unlocked = new Map();
let generation = 0;
let writes = Promise.resolve();
let syncing = false;
let syncAgain = false;
let syncDone = Promise.resolve();
let changingWorkspace = false;
let crdt: typeof import("./page-crdt.client");
const pageDocuments = new Map<string, PageDocument>();
let socket: PageSocket | undefined;
let realtimeEvents: SyncEvent[] = [];
export const pageDocument = (id: string) => {
  const page = pageDocuments.get(id);
  if (!page) throw new Error("ページが見つかりません");
  return page;
};
export function watchPage(id: string) {
  const state = useVault.getState();
  if (!state.cloud || !state.approved || state.phase !== "open") return () => {};
  socket?.close();
  const connection = new PageSocket(
    id,
    (event) => {
      if (event) realtimeEvents.push(event);
      void syncNow();
    },
    report,
    state.workspaces.find((w) => w.id === state.workspaceId)?.access
      ? state.workspaceId!
      : undefined,
  );
  socket = connection;
  return () => {
    connection.close();
    if (socket === connection) socket = undefined;
  };
}
function clearPages() {
  socket?.close();
  socket = undefined;
  realtimeEvents = [];
  for (const page of pageDocuments.values()) page.doc.destroy();
  pageDocuments.clear();
}
let releaseEditorLock: (() => void) | undefined;
async function acquireEditor() {
  if (releaseEditorLock || !navigator.locks) return;
  await new Promise<void>((resolve, reject) => {
    void navigator.locks
      .request("veylo-editor", { ifAvailable: true }, async (lock) => {
        if (!lock) {
          reject(new Error("別のタブで保管庫が開いています。先にそのタブをロックしてください"));
          return;
        }
        await new Promise<void>((release) => {
          releaseEditorLock = release;
          resolve();
        });
      })
      .catch(reject);
  });
}
function releaseEditor() {
  releaseEditorLock?.();
  releaseEditorLock = undefined;
}
interface State {
  phase: "loading" | "setup" | "locked" | "open";
  bundle?: KeyBundle;
  items: Item[];
  selected: string | null;
  pending: number;
  conflicts: number;
  syncStatus: string;
  cloud: boolean;
  approved: boolean;
  error: string;
  workspaces: (Workspace & { name: string })[];
  workspaceId: string | null;
}
export const useVault = create<State>(() => ({
  phase: "loading",
  items: [],
  selected: null,
  pending: 0,
  conflicts: 0,
  syncStatus: "この端末に保存",
  cloud: false,
  approved: false,
  error: "",
  workspaces: [],
  workspaceId: null,
}));
const set = useVault.setState;
const personalVault = () => useVault.getState().bundle?.vaults.find((v) => v.kind === "notes");
const notesVault = () => {
  const state = useVault.getState();
  const workspace = state.workspaces.find((w) => w.id === state.workspaceId && w.access);
  return workspace ? { id: workspace.id, keyVersion: 1, kind: "notes" as const } : personalVault();
};

async function cachedWorkspaces() {
  return workspaceSchema.array().parse((await db.meta.get("workspaces"))?.value ?? []);
}
async function loadWorkspaces(remote = false) {
  const bundle = useVault.getState().bundle;
  if (!bundle) return;
  let list = await cachedWorkspaces();
  if (remote) {
    const pending = (await db.meta.get("workspaceNamePending"))?.value as Workspace | undefined;
    if (pending) {
      await request(`/workspaces/${pending.id}`, { metadata: pending.metadata }, "PUT");
      await db.meta.delete("workspaceNamePending");
    }
    list = workspaceSchema.array().parse(await request("/workspaces"));
    await db.meta.put({ key: "workspaces", value: list });
  }
  const personal = bundle.vaults.find((v) => v.kind === "notes")!;
  if (!list.some((w) => w.id === personal.id))
    list.unshift({ id: personal.id, ownerId: bundle.id, metadata: null });
  if (list.some((w) => !w.access && (w.id !== personal.id || w.ownerId !== bundle.id)))
    throw new Error("ワークスペースの識別情報が不正です");
  if (useVault.getState().phase !== "open") return;
  const epoch = generation;
  const currentKeys = keys;
  await unlockWorkspaces(currentKeys, bundle, list);
  const workspaces = await Promise.all(
    list.map(async (w) => ({ ...w, name: await decryptWorkspaceName(currentKeys.get(w.id)!, w) })),
  );
  if (epoch !== generation || useVault.getState().phase !== "open") return;
  const selected = useVault.getState().workspaceId ?? (await db.meta.get("workspaceId"))?.value;
  set({
    workspaces,
    workspaceId: workspaces.some((w) => w.id === selected) ? (selected as string) : personal.id,
  });
}
async function updateWorkspaces(action: () => Promise<string | void>) {
  if (changingWorkspace || useVault.getState().phase !== "open")
    throw new Error("ワークスペースの処理中です。保管庫を解除してから操作してください");
  changingWorkspace = true;
  try {
    window.dispatchEvent(new Event("veylo:flush"));
    await writes;
    await syncDone;
    if (useVault.getState().phase !== "open") throw new Error("保管庫はロックされています");
    const id = await action();
    await loadWorkspaces();
    if (id) {
      if (!useVault.getState().workspaces.some((w) => w.id === id))
        throw new Error("ワークスペースが見つかりません");
      generation++;
      clearPages();
      set({ workspaceId: id, items: [], selected: null, error: "", syncStatus: "この端末に保存" });
      await db.meta.put({ key: "workspaceId", value: id });
      await refresh();
    }
  } finally {
    changingWorkspace = false;
  }
  void syncNow();
}
export async function switchWorkspace(id: string) {
  await updateWorkspaces(async () => id);
}
function requireWorkspaceCloud() {
  const state = useVault.getState();
  if (state.phase !== "open") throw new Error("保管庫を解除してください");
  if (!state.cloud || !state.approved || !navigator.onLine)
    throw new Error(
      "端末管理でパスキーを登録・ログインし、端末を承認してオンラインで操作してください",
    );
}
export async function createWorkspace(name: string) {
  requireWorkspaceCloud();
  await updateWorkspaces(async () => {
    const workspace = await newWorkspace(
      useVault.getState().bundle!,
      keys,
      workspaceNameSchema.parse(name),
    );
    await request("/workspaces", workspace);
    await db.meta.put({ key: "workspaces", value: [...(await cachedWorkspaces()), workspace] });
    return workspace.id;
  });
}
export async function renameWorkspace(name: string) {
  await updateWorkspaces(async () => {
    const state = useVault.getState();
    const workspace = state.workspaces.find((w) => w.id === state.workspaceId);
    if (!workspace || workspace.ownerId !== state.bundle?.id)
      throw new Error("名前を変更できるのは所有者だけです");
    if (workspace.access) requireWorkspaceCloud();
    const encrypted = {
      ...workspaceSchema.parse(workspace),
      metadata: await encryptWorkspaceName(keys.get(workspace.id)!, workspace.id, name),
    };
    if (state.cloud && state.approved && navigator.onLine)
      await request(`/workspaces/${workspace.id}`, { metadata: encrypted.metadata }, "PUT");
    else await db.meta.put({ key: "workspaceNamePending", value: encrypted });
    const list = await cachedWorkspaces();
    await db.meta.put({
      key: "workspaces",
      value: [...list.filter((w) => w.id !== workspace.id), encrypted],
    });
  });
}
export async function inviteToWorkspace() {
  requireWorkspaceCloud();
  const state = useVault.getState();
  const workspace = state.workspaces.find((w) => w.id === state.workspaceId);
  if (!workspace?.access || workspace.ownerId !== state.bundle!.id)
    throw new Error("追加ワークスペースの所有者だけが招待できます");
  const id = crypto.randomUUID();
  const token = encode(crypto.getRandomValues(new Uint8Array(32)));
  const secret = encode(crypto.getRandomValues(new Uint8Array(32)));
  const raw = await workspaceKeyBytes(keys, state.bundle!, workspace);
  try {
    const encryptedKey = await encryptWorkspaceInvitation(raw, workspace.id, id, secret);
    await request(`/workspaces/${workspace.id}/invitations`, { id, token, encryptedKey });
    return `${id}.${token}.${secret}`;
  } finally {
    raw.fill(0);
  }
}
export async function joinWorkspace(code: string) {
  requireWorkspaceCloud();
  const parts = code.trim().split(".");
  const [id, token, secret] = parts;
  if (
    parts.length !== 3 ||
    !idSchema.safeParse(id).success ||
    !/^[A-Za-z0-9_-]{43}$/.test(token) ||
    !/^[A-Za-z0-9_-]{43}$/.test(secret)
  )
    throw new Error("招待コードが不正です");
  await updateWorkspaces(async () => {
    const preview = await request<Workspace & { encryptedKey: unknown }>(
      "/workspaces/invitations/preview",
      { id, token },
    );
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
      const access = await wrapWorkspaceKey(useVault.getState().bundle!, keys, workspace.id, raw);
      const candidate = { ...workspace, access };
      const candidateKeys = new Map(keys);
      await unlockWorkspaces(candidateKeys, useVault.getState().bundle!, [candidate]);
      await decryptWorkspaceName(candidateKeys.get(workspace.id)!, candidate);
      await request("/workspaces/join", { id, token, access });
      await db.meta.put({
        key: "workspaces",
        value: [...(await cachedWorkspaces()), candidate],
      });
      return workspace.id;
    } finally {
      raw.fill(0);
    }
  });
}

const pendingCount = () => db.queue.filter((m) => m.item.vaultId === notesVault()?.id).count();
const conflictCount = () =>
  db.conflicts.filter((c) => c.local.vaultId === notesVault()?.id).count();
export const report = (e: unknown) => {
  set({
    error:
      e instanceof ApiError
        ? e.status === 401
          ? "同期にはパスキーでログインしてください"
          : e.status === 403
            ? "端末承認またはパスキーでの再認証が必要です"
            : `サーバーとの処理に失敗しました (${e.status})`
        : e instanceof Error
          ? e.message
          : "処理に失敗しました",
  });
};
async function refresh() {
  const epoch = generation;
  const currentKeys = keys;
  const rows = await db.items.toArray();
  const items: Item[] = [];
  for (const row of rows) {
    const vault = useVault.getState().bundle?.vaults.find((v) => v.id === row.item.vaultId);
    const shared = useVault
      .getState()
      .workspaces.some((w) => w.id === row.item.vaultId && w.access);
    if (!vault && !shared) throw new Error("不正な保管庫のアイテムを検出しました");
    if (row.item.vaultId !== notesVault()?.id) continue;
    const key = itemKey(currentKeys, row.item);
    const value = await decryptItem(key, row.item);
    const incoming = crdt.loadPage(value, row.item.revisionId, row.item.deleted);
    if (incoming.id !== row.id || crdt.pageDeleted(incoming) !== row.item.deleted) {
      incoming.doc.destroy();
      throw new Error("CRDT の識別情報が一致しません");
    }
    if (epoch !== generation) {
      incoming.doc.destroy();
      return;
    }
    const current = pageDocuments.get(row.id);
    if (current && crdt.mergePage(current, incoming)) incoming.doc.destroy();
    else {
      current?.doc.destroy();
      pageDocuments.set(row.id, incoming);
    }
    const page = pageDocuments.get(row.id)!;
    const item = crdt.readPage(page);
    if (item.id !== row.id || item.kind !== "notes")
      throw new Error("アイテムの識別情報が不正です");
    if (!crdt.pageDeleted(page)) items.push(item);
  }
  const pending = await pendingCount();
  const conflicts = await conflictCount();
  if (epoch !== generation) return;
  const selected = useVault.getState().selected;
  set({
    items,
    selected: items.some((i) => i.id === selected) ? selected : (items[0]?.id ?? null),
    pending,
    conflicts,
  });
}
export async function initialize() {
  const bundle = await db.bundle();
  set({ bundle, phase: bundle ? "locked" : "setup" });
  try {
    const me = await request<{ approved: boolean; userId: string }>("/me");
    if (bundle && bundle.id !== me.userId) throw new Error("アカウントと保管庫が一致しません");
    set({ cloud: true, approved: me.approved });
    if (me.approved) {
      await connectKeys();
      await syncNow();
    }
  } catch {
    /* Local use does not require an authentication session. */
  }
}
export async function createVault(password: string) {
  await acquireEditor();
  try {
    const existing = await db.bundle();
    if (existing) {
      set({ bundle: existing, phase: "locked" });
      throw new Error("保管庫は既に作成されています。マスターパスワードで解除してください");
    }
    const result = await setup(password);
    crdt = await import("./page-crdt.client");
    await db.meta.put({ key: "bundle", value: result.bundle });
    keys = result.keys;
    generation++;
    set({ bundle: result.bundle, phase: "open" });
    await loadWorkspaces();
    const welcome = createItem();
    welcome.title = "使い方";
    welcome.icon = "🌿";
    welcome.tags = ["はじめに"];
    welcome.favorite = true;
    welcome.blocks = [
      {
        type: "paragraph",
        content:
          "サイドバーの「＋」からページを作成できます。ページのタイトル、本文、タグを編集できます。",
      },
      { type: "heading", props: { level: 2 }, content: "ブロックの追加" },
      {
        type: "paragraph",
        content: "「/」を入力すると、見出し、リスト、テーブルなどのブロックを追加できます。",
      },
      { type: "checkListItem", props: { checked: true }, content: "保管庫を作成する" },
      { type: "checkListItem", props: { checked: false }, content: "ページを作成する" },
      {
        type: "checkListItem",
        props: { checked: false },
        content: "復旧キーを安全な場所に保管する",
      },
      { type: "heading", props: { level: 2 }, content: "保存と同期" },
      {
        type: "paragraph",
        content:
          "変更は端末で暗号化して自動保存され、オフラインでも編集できます。パスキーを登録すると、承認した端末間で暗号化したメモを同期できます。",
      },
    ];
    await save(welcome);
    set({ selected: welcome.id });
    return result.recoveryKey;
  } catch (error) {
    releaseEditor();
    throw error;
  }
}
export async function openVault(password: string, recovery = false) {
  const bundle = await db.bundle();
  if (!bundle) return;
  const opened = await unlock(bundle, password, recovery);
  crdt = await import("./page-crdt.client");
  await acquireEditor();
  keys = opened;
  generation++;
  set({ bundle, phase: "open", error: "" });
  try {
    await loadWorkspaces();
    await refresh();
  } catch (e) {
    keys.clear();
    clearPages();
    generation++;
    releaseEditor();
    set({ phase: "locked", items: [], selected: null, workspaces: [], workspaceId: null });
    throw e;
  }
}
export async function lockVault(keepEditor = false) {
  window.dispatchEvent(new Event("veylo:flush"));
  // A failed save must never prevent clearing decrypted state and releasing the editor lock.
  await writes.catch(() => {});
  generation++;
  keys.clear();
  clearPages();
  if (!keepEditor) releaseEditor();
  set({ phase: "locked", items: [], selected: null, workspaces: [], workspaceId: null, error: "" });
  window.dispatchEvent(new Event("veylo:locked"));
}
export function save(item: Item, deleted = false) {
  item = structuredClone(item);
  const state = useVault.getState();
  const vault = notesVault();
  const key = vault && keys.get(vault.id);
  if (!key || !vault || state.phase !== "open")
    return Promise.reject(new Error("保管庫はロックされています"));
  const parsed = itemSchema.safeParse(item);
  if (!parsed.success) throw new Error(parsed.error.issues[0].message);
  item = parsed.data;
  if (!deleted) assertParent(item, state.items);
  const previous = state.items.find((page) => page.id === item.id);
  set({
    items: deleted
      ? state.items.filter((i) => i.id !== item.id)
      : [...state.items.filter((i) => i.id !== item.id), item],
  });
  const write = writes
    .catch(() => {})
    .then(async () => {
      let page = pageDocuments.get(item.id);
      if (!page) {
        page = crdt.loadPage(item, item.id);
        pageDocuments.set(item.id, page);
      }
      crdt.editPage(page, item, previous, deleted);
      const encrypted = await encryptItem(
        key,
        vault.id,
        vault.keyVersion,
        item.id,
        crdt.snapshotPage(page),
        crdt.pageDeleted(page),
      );
      await db.save(encrypted);
      set({ pending: await pendingCount() });
      if (socket) void syncNow();
    });
  writes = write;
  write.catch(report);
  return write;
}
export async function add(parentId: string | null = null) {
  const item = createItem(parentId);
  item.order =
    Math.max(
      -1,
      ...useVault
        .getState()
        .items.filter((page) => page.parentId === parentId)
        .map((page) => page.order),
    ) + 1;
  await save(item);
  set({ selected: item.id });
}
export function movePage(id: string, targetId: string, placement: "before" | "after") {
  window.dispatchEvent(new Event("veylo:flush"));
  const state = useVault.getState();
  const vault = notesVault();
  const key = vault && keys.get(vault.id);
  const epoch = generation;
  if (!vault || !key || state.phase !== "open")
    return Promise.reject(new Error("保管庫はロックされています"));
  const changes = reorderPages(state.items, id, targetId, placement);
  if (!changes.length) return Promise.resolve();
  set({
    items: state.items.map((page) => changes.find((change) => change.id === page.id) ?? page),
  });
  const write = writes
    .catch(() => {})
    .then(async () => {
      const encrypted: EncryptedItem[] = [];
      for (const page of changes) {
        const document = pageDocument(page.id);
        crdt.editPage(
          document,
          page,
          state.items.find((item) => item.id === page.id),
        );
        encrypted.push(
          await encryptItem(
            key,
            vault.id,
            vault.keyVersion,
            page.id,
            crdt.snapshotPage(document),
            crdt.pageDeleted(document),
          ),
        );
      }
      if (epoch !== generation || useVault.getState().phase !== "open")
        throw new Error("保管庫はロックされています");
      await db.transaction("rw", [db.items, db.queue, db.revisions], async () => {
        for (const page of encrypted) await db.save(page);
      });
      set({ pending: await pendingCount() });
      if (socket) void syncNow();
    });
  writes = write.catch(() => {});
  return write;
}
export function importNotion(data: NotionImport) {
  window.dispatchEvent(new Event("veylo:flush"));
  const epoch = generation;
  const vault = notesVault();
  const key = vault && keys.get(vault.id);
  const assertOpen = () => {
    if (!key || !vault || epoch !== generation || useVault.getState().phase !== "open")
      throw new Error("保管庫はロックされています。解除してから取り込んでください");
  };
  const write = writes
    .catch(() => {})
    .then(async () => {
      assertOpen();
      const links = new Map<string, string>();
      const attachments: { id: string; asset: Attachment; uploaded: number }[] = [];
      for (const file of data.attachments) {
        assertOpen();
        const asset = await encryptAttachment(key!, vault!.id, vault!.keyVersion, file.bytes);
        links.set(`veylo-file:${file.reference}`, `veylo-file:${asset.id}`);
        links.set(`#file=${file.reference}`, `#file=${asset.id}`);
        attachments.push({ id: asset.id, asset, uploaded: 0 });
      }
      const rewrite = (value: unknown): unknown => {
        if (Array.isArray(value)) return value.map(rewrite);
        if (typeof value !== "object" || value === null) return value;
        return Object.fromEntries(
          Object.entries(value).map(([field, child]) => [
            field,
            (field === "url" || field === "href") && typeof child === "string"
              ? (links.get(child) ?? child)
              : rewrite(child),
          ]),
        );
      };
      const pages = data.pages.map((page) => itemSchema.parse(rewrite(page)));
      const nextOrder = new Map<string | null, number>();
      for (const page of useVault.getState().items)
        nextOrder.set(page.parentId, Math.max(nextOrder.get(page.parentId) ?? -1, page.order));
      for (const page of pages) {
        page.order = (nextOrder.get(page.parentId) ?? -1) + 1;
        nextOrder.set(page.parentId, page.order);
      }
      const allPages = [...useVault.getState().items, ...pages];
      const encrypted: EncryptedItem[] = [];
      for (const page of pages) {
        assertOpen();
        assertParent(page, allPages);
        const document = crdt.loadPage(page, page.id);
        try {
          encrypted.push(
            await encryptItem(
              key!,
              vault!.id,
              vault!.keyVersion,
              page.id,
              crdt.snapshotPage(document),
            ),
          );
        } finally {
          document.doc.destroy();
        }
      }
      assertOpen();
      // 暗号化・検証を終えてから一括保存し、失敗時の半端な取り込みを防ぐ。
      await db.transaction("rw", [db.items, db.queue, db.revisions, db.attachments], async () => {
        assertOpen();
        await db.items.bulkAdd(encrypted.map((item) => ({ id: item.id, item, version: 0 })));
        await db.queue.bulkAdd(
          encrypted.map((item) => ({ id: item.revisionId, baseVersion: 0, item })),
        );
        await db.revisions.bulkAdd(
          encrypted.map((item) => ({ id: item.revisionId, itemId: item.id, item })),
        );
        await db.attachments.bulkAdd(attachments);
      });
      const pending = await pendingCount();
      if (epoch === generation && useVault.getState().phase === "open") {
        for (const page of pages) pageDocuments.set(page.id, crdt.loadPage(page, page.id));
        set({
          items: [...useVault.getState().items, ...pages],
          selected: pages[0]?.id ?? null,
          pending,
        });
      }
    });
  writes = write.catch(() => {});
  return write;
}
export async function remove(item: Item) {
  for (const child of useVault.getState().items.filter((i) => i.parentId === item.id))
    await save({ ...child, parentId: item.parentId });
  await save(item, true);
  set({ selected: useVault.getState().items.find((i) => i.kind === item.kind)?.id ?? null });
}
async function mergeConflicts() {
  if (useVault.getState().phase !== "open") return;
  const epoch = generation;
  const currentKeys = keys;
  const vault = notesVault()!;
  const key = currentKeys.get(vault.id)!;
  const merge = writes
    .catch(() => {})
    .then(async () => {
      for (const conflict of await db.conflicts.toArray()) {
        if (conflict.local.vaultId !== vault.id || epoch !== generation) continue;
        const row = await db.items.get(conflict.id);
        if (!row) continue;
        const localValue = await decryptItem(itemKey(currentKeys, row.item), row.item);
        const remoteValue = await decryptItem(
          itemKey(currentKeys, conflict.remote),
          conflict.remote,
        );
        // Unrelated legacy snapshots retain the existing explicit conflict recovery.
        if (!(localValue as { crdt?: unknown }).crdt || !(remoteValue as { crdt?: unknown }).crdt)
          continue;
        const remote = crdt.loadPage(
          remoteValue,
          conflict.remote.revisionId,
          conflict.remote.deleted,
        );
        try {
          if (remote.id !== row.id || crdt.pageDeleted(remote) !== conflict.remote.deleted)
            throw new Error("CRDT の識別情報が不正です");
          const local =
            pageDocuments.get(row.id) ??
            crdt.loadPage(localValue, row.item.revisionId, row.item.deleted);
          if (!crdt.mergePage(local, remote)) continue;
          pageDocuments.set(row.id, local);
          const encrypted = await encryptItem(
            key,
            vault.id,
            vault.keyVersion,
            row.id,
            crdt.snapshotPage(local),
            crdt.pageDeleted(local),
          );
          if (epoch !== generation || useVault.getState().phase !== "open") return;
          await db.transaction("rw", [db.items, db.queue, db.conflicts, db.revisions], async () => {
            await db.items.put({ id: row.id, item: conflict.remote, version: conflict.version });
            await db.revisions.put({
              id: conflict.remote.revisionId,
              itemId: row.id,
              item: conflict.remote,
              version: conflict.version,
            });
            await db.save(encrypted);
            await db.conflicts.delete(row.id);
          });
          syncAgain = true;
        } finally {
          remote.doc.destroy();
        }
      }
    });
  writes = merge;
  await merge;
}

export async function syncNow() {
  const state = useVault.getState();
  if (!state.cloud || !state.approved || !navigator.onLine || changingWorkspace) return;
  if (syncing) {
    syncAgain = true;
    return;
  }
  syncing = true;
  let finish!: () => void;
  syncDone = new Promise<void>((resolve) => {
    finish = resolve;
  });
  syncAgain = false;
  set({ syncStatus: "同期しています…" });
  try {
    window.dispatchEvent(new Event("veylo:flush"));
    await writes;
    await connectKeys();
    await loadWorkspaces(true);
    const vaultId = notesVault()!.id;
    const shared = useVault.getState().workspaces.some((w) => w.id === vaultId && w.access);
    for (const row of await db.attachments
      .where("uploaded")
      .equals(0)
      .filter((r) => r.asset.vaultId === notesVault()?.id)
      .toArray()) {
      await request(`/files/${row.id}`, row.asset, "PUT");
      await db.attachments.update(row.id, { uploaded: 1 });
    }
    const events = realtimeEvents;
    realtimeEvents = [];
    for (const event of events) {
      if (event.item.vaultId !== notesVault()?.id) throw new Error("不正な保管庫の同期要求です");
      await db.apply(event);
    }
    await synchronize(
      db,
      {
        ...api,
        pull: shared
          ? async (cursor) =>
              pullSchema.parse(await request(`/sync?workspace=${vaultId}&cursor=${cursor}`))
          : api.pull,
        push: (mutation) => (socket ? socket.push(mutation) : api.push(mutation)),
      },
      vaultId,
    );
    await mergeConflicts();
    await writes;
    if (useVault.getState().phase === "open") await refresh();
    set({
      syncStatus: "同期済み",
      pending: await pendingCount(),
      conflicts: await conflictCount(),
    });
  } catch (e) {
    set({ syncStatus: "同期を再試行します" });
    if (!(e instanceof TypeError)) report(e);
  } finally {
    syncing = false;
    finish();
    if (syncAgain) {
      syncAgain = false;
      queueMicrotask(() => void syncNow());
    }
  }
}
export async function connect(mode: "register" | "login") {
  const bundle = await db.bundle();
  if (mode === "register" && !bundle) throw new Error("先にこの端末で保管庫を作成してください");
  let session: { approved: boolean; userId: string };
  if (mode === "register") {
    const options = await request<Parameters<typeof startRegistration>[0]["optionsJSON"]>(
      "/auth/register/options",
      { bundleId: bundle!.id },
    );
    const response = await startRegistration({ optionsJSON: options });
    session = await request("/auth/register/verify", { response, bundle, name: "このブラウザ" });
  } else {
    const options = await request<Parameters<typeof startAuthentication>[0]["optionsJSON"]>(
      "/auth/login/options",
      {},
    );
    session = await request(
      "/auth/login/verify",
      await startAuthentication({ optionsJSON: options }),
    );
  }
  const bound = (await db.meta.get("userId"))?.value;
  if ((bound && bound !== session.userId) || (bundle && bundle.id !== session.userId)) {
    await request("/logout", {});
    throw new Error("このローカル保管庫は別のアカウントに接続されています");
  }
  await db.meta.put({ key: "userId", value: session.userId });
  set({ cloud: true, approved: session.approved });
  if (!session.approved) return;
  await connectKeys();
  await syncNow();
}
export async function connectKeys() {
  const remote = await request<{ bundle: KeyBundle | null; version: number }>("/keys");
  const local = await db.bundle();
  if (remote.bundle) {
    remote.bundle = keyBundleSchema.parse(remote.bundle);
    if (local && remote.bundle.id !== local.id)
      throw new Error(
        "クラウドには別の保管庫があります。新しいブラウザプロファイルでログインしてください",
      );
    const localVersion = Number((await db.meta.get("keyVersion"))?.value ?? 0);
    if (remote.version < localVersion) throw new Error("鍵バージョンの巻き戻しを検出しました");
    const changed =
      local && JSON.stringify(keyBundleSchema.parse(local)) !== JSON.stringify(remote.bundle);
    if (changed && localVersion > 0 && remote.version === localVersion)
      throw new Error("鍵データの差し替えを検出しました");
    const memory = useVault.getState().bundle;
    const memoryChanged =
      memory && JSON.stringify(keyBundleSchema.parse(memory)) !== JSON.stringify(remote.bundle);
    if (memoryChanged && useVault.getState().phase === "open") await lockVault();
    await db.meta.put({ key: "bundle", value: remote.bundle });
    await db.meta.put({ key: "keyVersion", value: remote.version });
    if (!local || memoryChanged || !memory) set({ bundle: remote.bundle, phase: "locked" });
  } else if (local) {
    const result = await request<{ version: number }>("/keys", { bundle: local, baseVersion: 0 });
    await db.meta.put({ key: "keyVersion", value: result.version });
  }
}
export async function checkApproval() {
  const me = await request<{ approved: boolean }>("/me");
  set({ approved: me.approved });
  if (me.approved) {
    await connectKeys();
    await syncNow();
  }
  return me.approved;
}
export async function reauthenticate() {
  const options = await request<Parameters<typeof startAuthentication>[0]["optionsJSON"]>(
    "/auth/reauth/options",
    {},
  );
  await request("/auth/reauth/verify", await startAuthentication({ optionsJSON: options }));
}
export async function verifyMaster(password: string) {
  const b = useVault.getState().bundle;
  if (!b) throw new Error("保管庫がありません");
  await unlock(b, password);
}
export async function updatePassword(old: string, password: string, recovery = false) {
  const bundle = useVault.getState().bundle;
  if (!bundle) return;
  const next = await changePassword(bundle, old, password, recovery);
  if (useVault.getState().cloud) {
    await reauthenticate();
    const version = Number((await db.meta.get("keyVersion"))?.value ?? 0);
    const result = await request<{ version: number }>("/keys", {
      bundle: next,
      baseVersion: version,
    });
    await db.meta.put({ key: "keyVersion", value: result.version });
  }
  await db.meta.put({ key: "bundle", value: next });
  set({ bundle: next });
}
export async function backup(password: string) {
  await verifyMaster(password);
  await writes;
  const bundle = await db.bundle();
  const rows = await db.items.toArray();
  const ids = new Set<string>();
  for (const row of rows) {
    const content = JSON.stringify(await decryptItem(itemKey(keys, row.item), row.item));
    for (const match of content.matchAll(/(?:veylo-file:|#file=)([0-9a-f-]{36})/g))
      ids.add(match[1]);
  }
  for (const id of ids) await loadAttachment(id);
  const assets = (await db.attachments.toArray()).map((r) => r.asset);
  for (const asset of assets) await decryptAttachment(keys, asset);
  const text = JSON.stringify(
    await createBackup(
      bundle!,
      keys,
      rows.map((r) => r.item),
      assets,
      await cachedWorkspaces(),
    ),
    null,
    2,
  );
  if (new TextEncoder().encode(text).length > 64 * 1024 * 1024)
    throw new Error("バックアップは64MBまでです。添付ファイルを整理してください");
  return text;
}
export async function restore(text: string, password: string, recovery = false) {
  const { backup: data, keys: restoredKeys } = await verifyBackup(
    JSON.parse(text),
    password,
    recovery,
  );
  crdt = await import("./page-crdt.client");
  const existing = await db.bundle();
  if (existing && existing.id !== data.bundle.id)
    throw new Error("別の保管庫への復元は新しいブラウザプロファイルで実行してください");
  for (const item of data.items) {
    const shared = data.workspaces?.some((w) => w.id === item.vaultId && w.access);
    if (!shared && data.bundle.vaults.find((v) => v.id === item.vaultId)?.kind !== "notes")
      continue;
    const raw = await decryptItem(itemKey(restoredKeys, item), item);
    const value = itemSchema.parse(raw);
    if (value.id !== item.id || value.kind !== "notes")
      throw new Error("バックアップの識別情報が不正です");
    const document = crdt.loadPage(raw, item.revisionId, item.deleted);
    try {
      if (crdt.pageDeleted(document) !== item.deleted)
        throw new Error("CRDT の削除状態が一致しません");
    } finally {
      document.doc.destroy();
    }
  }
  if (existing && JSON.stringify(keyBundleSchema.parse(existing)) !== JSON.stringify(data.bundle))
    throw new Error(
      "既存の鍵とバックアップの鍵が異なります。空のブラウザプロファイルへ復元してください",
    );
  // Import only missing items: restoring an old backup must never overwrite newer edits.
  await acquireEditor();
  try {
    await db.transaction(
      "rw",
      [db.meta, db.items, db.queue, db.revisions, db.attachments],
      async () => {
        if (!existing) await db.meta.put({ key: "bundle", value: data.bundle });
        if (data.workspaces) {
          const cached = await cachedWorkspaces();
          await db.meta.put({
            key: "workspaces",
            value: [
              ...cached,
              ...data.workspaces.filter((w) => !cached.some((c) => c.id === w.id)),
            ],
          });
        }
        for (const item of data.items)
          if (!(await db.items.get(item.id))) {
            await db.items.put({ id: item.id, item, version: 0 });
            if (
              data.bundle.vaults.find((v) => v.id === item.vaultId)?.kind === "notes" ||
              data.workspaces?.some((w) => w.id === item.vaultId && w.access)
            )
              await db.queue.put({ id: item.revisionId, baseVersion: 0, item });
            await db.revisions.put({ id: item.revisionId, itemId: item.id, item });
          }
        for (const asset of data.attachments)
          if (!(await db.attachments.get(asset.id)))
            await db.attachments.put({ id: asset.id, asset, uploaded: 0 });
      },
    );
    keys = restoredKeys;
    generation++;
    set({ bundle: existing ?? data.bundle, phase: "open" });
    await loadWorkspaces();
    await refresh();
  } catch (error) {
    keys.clear();
    clearPages();
    generation++;
    releaseEditor();
    const bundle = await db.bundle();
    set({
      bundle,
      phase: bundle ? "locked" : "setup",
      items: [],
      selected: null,
      workspaces: [],
      workspaceId: null,
    });
    throw error;
  }
}
export async function history(itemId: string) {
  const rows = await db.revisions.where("itemId").equals(itemId).toArray();
  return Promise.all(
    rows
      .sort((a, b) => b.item.updatedAt - a.item.updatedAt)
      .map(async (r) => ({
        id: r.id,
        date: r.item.updatedAt,
        item: itemSchema.parse(await decryptItem(itemKey(keys, r.item), r.item)),
      })),
  );
}
export async function conflicts() {
  return Promise.all(
    (await db.conflicts.filter((c) => c.local.vaultId === notesVault()?.id).toArray()).map(
      async (c) => ({
        ...c,
        localItem: itemSchema.parse(await decryptItem(itemKey(keys, c.local), c.local)),
        remoteItem: itemSchema.parse(await decryptItem(itemKey(keys, c.remote), c.remote)),
      }),
    ),
  );
}
export async function resolve(id: string, choice: "local" | "remote" | "both") {
  const conflict = await db.conflicts.get(id);
  if (!conflict) return;
  const local = itemSchema.parse(await decryptItem(itemKey(keys, conflict.local), conflict.local));
  await db.transaction("rw", [db.items, db.queue, db.conflicts], async () => {
    for (const m of await db.queue.toArray()) if (m.item.id === id) await db.queue.delete(m.id);
    await db.items.put({ id, item: conflict.remote, version: conflict.version });
    await db.conflicts.delete(id);
  });
  if (choice === "local") await save(local, conflict.local.deleted);
  if (choice === "both")
    await save({
      ...local,
      id: crypto.randomUUID(),
      title: `${local.title}（競合コピー）`,
      parentId: null,
    });
  await refresh();
  await syncNow();
}
export async function uploadAttachment(file: File, _item: Item) {
  const vault = notesVault()!;
  const key = keys.get(vault.id)!;
  const asset = await encryptAttachment(
    key,
    vault.id,
    vault.keyVersion,
    new Uint8Array(await file.arrayBuffer()),
  );
  await db.attachments.put({ id: asset.id, asset, uploaded: 0 });
  return `veylo-file:${asset.id}`;
}
export async function attachmentUrl(value: string) {
  const epoch = generation;
  if (!/^veylo-file:[0-9a-f-]{36}$/.test(value))
    throw new Error("外部ファイルの自動読み込みは無効です");
  const asset = await loadAttachment(value.slice("veylo-file:".length));
  const bytes = await decryptAttachment(keys, asset);
  if (epoch !== generation || useVault.getState().phase !== "open")
    throw new Error("保管庫はロックされています");
  const png = bytes[0] === 137 && bytes[1] === 80 && bytes[2] === 78 && bytes[3] === 71;
  const jpeg = bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255;
  const gif = new TextDecoder().decode(bytes.subarray(0, 6)).match(/^GIF8[79]a$/);
  const webp =
    new TextDecoder().decode(bytes.subarray(0, 4)) === "RIFF" &&
    new TextDecoder().decode(bytes.subarray(8, 12)) === "WEBP";
  const type = png
    ? "image/png"
    : jpeg
      ? "image/jpeg"
      : gif
        ? "image/gif"
        : webp
          ? "image/webp"
          : "application/octet-stream";
  return URL.createObjectURL(new Blob([bytes as BlobPart], { type }));
}
async function loadAttachment(id: string) {
  let asset = (await db.attachments.get(id))?.asset;
  if (!asset) {
    asset = attachmentSchema.parse(await request(`/files/${id}`));
    if (asset.id !== id) throw new Error("添付IDが不正です");
    await db.attachments.put({ id, asset, uploaded: 1 });
  }
  return asset;
}

export async function rotate(vaultId: string, password: string, recoveryKey: string) {
  const bundle = useVault.getState().bundle!;
  await lockVault(true);
  set({ phase: "loading" });
  try {
    const next = await rotateVault(bundle, vaultId, password, recoveryKey);
    if (useVault.getState().cloud) {
      await reauthenticate();
      const version = Number((await db.meta.get("keyVersion"))?.value);
      const result = await request<{ version: number }>("/keys", {
        bundle: next,
        baseVersion: version,
      });
      await db.meta.put({ key: "keyVersion", value: result.version });
    }
    await db.meta.put({ key: "bundle", value: next });
    const opened = await unlock(next, password);
    const vault = next.vaults.find((v) => v.id === vaultId)!;
    for (const row of await db.items.toArray())
      if (row.item.vaultId === vaultId) {
        const value = await decryptItem(itemKey(opened, row.item), row.item);
        itemSchema.parse(value);
        await db.save(
          await encryptItem(
            opened.get(vaultId)!,
            vaultId,
            vault.keyVersion,
            row.id,
            value,
            row.item.deleted,
          ),
        );
      }
    keys = opened;
    generation++;
    set({ bundle: next, phase: "open" });
    await loadWorkspaces();
    await refresh();
    await syncNow();
  } catch (error) {
    keys.clear();
    releaseEditor();
    set({
      bundle: await db.bundle(),
      phase: "locked",
      items: [],
      selected: null,
      workspaces: [],
      workspaceId: null,
    });
    throw error;
  }
}
export async function disconnect() {
  await request("/logout", {});
  socket?.close();
  socket = undefined;
  realtimeEvents = [];
  set({ cloud: false, approved: false, syncStatus: "この端末に保存" });
}

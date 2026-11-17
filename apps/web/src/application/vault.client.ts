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
  encryptAttachment,
  decryptAttachment,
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
  type Unlocked,
} from "@veylo/crypto";
import {
  createItem,
  itemSchema,
  assertParent,
  pageHierarchy,
  reorderPages,
  type Item,
} from "@veylo/core";
import {
  keyBundleSchema,
  attachmentSchema,
  workspaceSchema,
  workspaceNameSchema,
  envelopeSchema,
  idSchema,
  pullSchema,
  type KeyBundle,
  type EncryptedItem,
  type SyncEvent,
  type Workspace,
  type Attachment,
} from "@veylo/shared";
import { applySyncEvent, synchronize } from "@veylo/sync";
import { api, request, ApiError } from "@veylo/api-client";
import { writeBackup, readBackup, restoreMissing } from "./backup.client";
import { PageSocket } from "./page-socket.client";
import type * as PageCrdt from "./page-crdt.client";
import type { LocalItem, Conflict } from "@veylo/storage";
import type { PageDocument } from "./page-crdt.client";
import { authenticate, reauthenticate } from "./passkeys.client";
export { reauthenticate } from "./passkeys.client";
import type { NotionImport } from "./notion-import.client";
import { persistNotionImport } from "./notion-import-storage.client";

export const db = new LocalStore();
let keys: Unlocked = new Map();
let generation = 0;
// Invalidate pending unlocks as soon as locking starts, while accepted edits finish saving.
let lockGeneration = 0;
const attachmentUrls = new Set<string>();
const lockChannel =
  typeof window !== "undefined" && typeof BroadcastChannel !== "undefined"
    ? new BroadcastChannel("veylo-vault")
    : undefined;
if (lockChannel)
  lockChannel.onmessage = (event) => {
    if (event.data === "lock") void lockVault(false, false).catch(report);
  };
function assertNotLocked(epoch: number) {
  if (epoch !== lockGeneration) throw new Error("保管庫はロックされています");
}
function isOpenGeneration(epoch: number) {
  return epoch === generation && useVault.getState().phase === "open";
}
function assertOpenGeneration(epoch: number) {
  if (!isOpenGeneration(epoch)) throw new Error("保管庫はロックされています");
}
// Queue recovery never replaces the original operation promise returned to its caller.
let writes = Promise.resolve();
let syncAgain = false;
let syncDone: Promise<void> | undefined;
let initializing: Promise<void> | undefined;
let changingWorkspace = false;
let crdt: typeof PageCrdt;
const pageDocuments = new Map<string, PageDocument>();
let socket: PageSocket | undefined;
let realtimeEvents: SyncEvent[] = [];
const dirtyPages = new Map<string, number>();
let editSequence = 0;
export function markPageDirty(id: string) {
  const sequence = ++editSequence;
  dirtyPages.set(id, sequence);
  set({ unsaved: dirtyPages.size });
  return sequence;
}
function savedPage(id: string, sequence: number) {
  if (dirtyPages.get(id) === sequence) dirtyPages.delete(id);
  set({ unsaved: dirtyPages.size, ...(dirtyPages.size === 0 ? { saveFailed: false } : {}) });
}
function failedSave(error: unknown) {
  set({ saveFailed: true });
  report(error);
}
function assertSaved() {
  if (dirtyPages.size)
    throw new Error("この端末に保存できていない変更があります。保存を再試行してください");
}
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
      syncInBackground();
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
  for (const url of attachmentUrls) URL.revokeObjectURL(url);
  attachmentUrls.clear();
  dirtyPages.clear();
  set({ unsaved: 0, saveFailed: false });
}
let releaseEditorLock: (() => void) | undefined;
async function acquireEditor(epoch = lockGeneration) {
  assertNotLocked(epoch);
  if (releaseEditorLock || !navigator.locks) return;
  await new Promise<void>((resolve, reject) => {
    void navigator.locks
      .request("veylo-editor", { ifAvailable: true }, async (lock) => {
        if (epoch !== lockGeneration) {
          reject(new Error("保管庫はロックされています"));
          return;
        }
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
  unsaved: number;
  saveFailed: boolean;
  conflicts: number;
  syncStatus: string;
  cloud: boolean;
  approved: boolean;
  deviceId?: string;
  error: string;
  workspaces: (Workspace & { name: string })[];
  workspaceId: string | null;
}
export const useVault = create<State>(() => ({
  phase: "loading",
  items: [],
  selected: null,
  pending: 0,
  unsaved: 0,
  saveFailed: false,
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
  return workspace
    ? { id: workspace.id, keyVersion: workspace.keyVersion ?? 1, kind: "notes" as const }
    : personalVault();
};

async function cachedWorkspaces() {
  return workspaceSchema.array().parse((await db.meta.get("workspaces"))?.value ?? []);
}
async function fetchWorkspaces(cached: Workspace[]) {
  const pending = (await db.meta.get("workspaceNamePending"))?.value as Workspace | undefined;
  if (pending) {
    await request(`/workspaces/${pending.id}`, { metadata: pending.metadata }, "PUT");
    await db.meta.delete("workspaceNamePending");
  }
  const list = workspaceSchema.array().parse(await request("/workspaces"));
  for (const workspace of list) {
    const previous = cached.find((w) => w.id === workspace.id);
    if ((workspace.keyVersion ?? 1) < (previous?.keyVersion ?? 1))
      throw new Error("鍵バージョンの巻き戻しを検出しました");
  }
  const active = new Set(list.map((w) => w.id));
  list.push(
    ...cached.filter((w) => w.access && !active.has(w.id)).map((w) => ({ ...w, revoked: true })),
  );
  return list;
}
async function loadWorkspaces(remote = false) {
  const bundle = useVault.getState().bundle;
  if (!bundle) return;
  const cached = await cachedWorkspaces();
  const list = remote ? await fetchWorkspaces(cached) : cached;
  if (useVault.getState().phase !== "open") return;
  const epoch = generation;
  // Pending imports must not repopulate the live key map after locking.
  const currentKeys = new Map(keys);
  const state = await workspaceState(bundle, currentKeys, list, cached);
  if (!isOpenGeneration(epoch)) return;
  if (remote)
    await db.meta.put({
      key: "workspaces",
      value: workspaceSchema.array().parse([...state.workspaces, ...list.filter((w) => w.revoked)]),
    });
  if (!isOpenGeneration(epoch)) return;
  if (useVault.getState().workspaceId !== state.workspaceId) {
    generation++;
    clearPages();
    set({ items: [], selected: null });
  }
  keys = currentKeys;
  set(state);
}
async function workspaceState(
  bundle: KeyBundle,
  currentKeys: Unlocked,
  list: Workspace[],
  cached: Workspace[] = [],
) {
  const personal = bundle.vaults.find((v) => v.kind === "notes")!;
  if (!list.some((w) => w.id === personal.id))
    list.unshift({ id: personal.id, ownerId: bundle.id, metadata: null });
  if (list.some((w) => !w.access && (w.id !== personal.id || w.ownerId !== bundle.id)))
    throw new Error("ワークスペースの識別情報が不正です");
  await unlockWorkspaces(currentKeys, bundle, list);
  let nameFailed = false;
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
              currentKeys.get(w.id)!,
              candidate,
              previousKeys,
            );
            return { ...candidate, name };
          } catch {
            nameFailed = true;
          }
        }
        return { ...w, name: "名前を復号できないワークスペース" };
      }),
  );
  const selected = useVault.getState().workspaceId ?? (await db.meta.get("workspaceId"))?.value;
  return {
    workspaces,
    workspaceId: workspaces.some((w) => w.id === selected) ? (selected as string) : personal.id,
    ...(nameFailed
      ? { error: "一部のワークスペース名を復号できません。所有者に確認してください" }
      : {}),
  };
}
async function updateWorkspaces(action: () => Promise<string | void>) {
  if (changingWorkspace || useVault.getState().phase !== "open")
    throw new Error("ワークスペースの処理中です。保管庫を解除してから操作してください");
  changingWorkspace = true;
  try {
    window.dispatchEvent(new Event("veylo:flush"));
    await writes;
    await syncDone?.catch(reportSyncFailure);
    if (useVault.getState().phase !== "open") throw new Error("保管庫はロックされています");
    const id = await action();
    await loadWorkspaces();
    await writes;
    assertSaved();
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
  syncInBackground();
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
    await request(`/workspaces/${workspace.id}/invitations`, {
      id,
      token,
      encryptedKey,
      keyVersion: workspace.keyVersion ?? 1,
    });
    return `${id}.${token}.${secret}`;
  } finally {
    raw.fill(0);
  }
}
export async function stopSharing() {
  requireWorkspaceCloud();
  await updateWorkspaces(async () => {
    const state = useVault.getState();
    const workspace = state.workspaces.find((w) => w.id === state.workspaceId);
    if (!workspace?.access || workspace.ownerId !== state.bundle!.id)
      throw new Error("共有を停止できるのは所有者だけです");
    const next = await rotateWorkspace(state.bundle!, keys, workspace);
    await reauthenticate();
    await request(`/workspaces/${workspace.id}/stop-sharing`, {
      access: next.access,
      metadata: next.metadata,
      baseVersion: workspace.keyVersion ?? 1,
    });
    await loadWorkspaces(true);
    return workspace.id;
  });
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
        value: [...(await cachedWorkspaces()).filter((w) => w.id !== candidate.id), candidate],
      });
      return workspace.id;
    } finally {
      raw.fill(0);
    }
  });
}

const pendingCount = () => db.queue.count();
const conflictCount = () =>
  db.conflicts.filter((c) => c.local.vaultId === notesVault()?.id).count();
export const report = (e: unknown) => {
  if (e instanceof ApiError && e.status === 401) clearCloudSession();
  set({ error: errorMessage(e) });
};
function errorMessage(error: unknown) {
  if (!(error instanceof ApiError))
    return error instanceof Error ? error.message : "処理に失敗しました";
  const code =
    error.data && typeof error.data === "object" && "error" in error.data
      ? error.data.error
      : undefined;
  if (code === "LAST_APPROVED_DEVICE")
    return "最後の承認済み端末は失効できません。先に別の端末を承認してください";
  if (error.status === 401) return "同期にはパスキーでログインしてください";
  if (error.status === 403) return "端末承認またはパスキーでの再認証が必要です";
  return `サーバーとの処理に失敗しました (${error.status})`;
}
async function incomingCandidate(id: string) {
  const current = pageDocuments.get(id);
  const row = !current && (await db.items.get(id));
  return current
    ? crdt.loadPage(crdt.snapshotPage(current), current.base)
    : row
      ? crdt.loadPage(
          await decryptItem(itemKey(keys, row.item), row.item),
          row.item.revisionId,
          row.item.deleted,
        )
      : undefined;
}
function assertPageIdentity(page: PageDocument, id: string, deleted: boolean, message: string) {
  if (page.id !== id || crdt.pageDeleted(page) !== deleted) throw new Error(message);
}
function validateCandidatePage(
  value: unknown,
  item: EncryptedItem,
  candidate: PageDocument | undefined,
) {
  if (itemSchema.parse(value).id !== item.id) throw new Error("CRDT のページIDが一致しません");
  const page = crdt.loadPage(value, item.revisionId, item.deleted);
  try {
    assertPageIdentity(page, item.id, item.deleted, "CRDT の識別情報が一致しません");
    if (candidate) crdt.mergePage(candidate, page);
  } finally {
    page.doc.destroy();
  }
}
async function validateIncomingItem(item: EncryptedItem, isolate = false) {
  const epoch = generation;
  let unauthenticated = false;
  const value = await decryptItem(itemKey(keys, item), item).catch((error) => {
    assertOpenGeneration(epoch);
    if (!isolate) throw error;
    if (error instanceof DOMException && error.name === "OperationError") {
      unauthenticated = true;
      return;
    }
    // JSON parsing happens only after both encrypted envelopes have authenticated.
    if (error instanceof SyntaxError) return undefined;
    throw error;
  });
  assertOpenGeneration(epoch);
  if (unauthenticated) {
    report(
      new Error(
        "認証できない更新を隔離しました。正常な内容と未送信の編集は保持しています。所有者に確認してください",
      ),
    );
    return "unauthenticated" as const;
  }
  if (useVault.getState().bundle?.vaults.find((v) => v.id === item.vaultId)?.kind === "passwords")
    return;
  const candidate = await incomingCandidate(item.id);
  try {
    assertOpenGeneration(epoch);
    validateCandidatePage(value, item, candidate);
  } catch (error) {
    if (!isolate || !isOpenGeneration(epoch)) throw error;
    report(
      new Error(
        "不正なページ更新を隔離しました。正常な内容は保持しています。ページ履歴から復元するか、所有者に確認してください",
      ),
    );
    return false;
  } finally {
    candidate?.doc.destroy();
  }
}
function assertKnownVault(item: EncryptedItem, currentKeys: Unlocked) {
  const vault = useVault.getState().bundle?.vaults.find((v) => v.id === item.vaultId);
  const shared = useVault.getState().workspaces.some((w) => w.id === item.vaultId && w.access);
  if (!vault && !shared && !currentKeys.has(item.vaultId))
    throw new Error("不正な保管庫のアイテムを検出しました");
}
async function refreshPage(row: LocalItem, epoch: number, currentKeys: Unlocked) {
  assertKnownVault(row.item, currentKeys);
  if (row.item.vaultId !== notesVault()?.id) return;
  const key = itemKey(currentKeys, row.item);
  const value = await decryptItem(key, row.item);
  const incoming = crdt.loadPage(value, row.item.revisionId, row.item.deleted);
  try {
    assertPageIdentity(incoming, row.id, row.item.deleted, "CRDT の識別情報が一致しません");
  } catch (error) {
    incoming.doc.destroy();
    throw error;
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
  if (item.id !== row.id || item.kind !== "notes") throw new Error("アイテムの識別情報が不正です");
}
async function refresh() {
  const epoch = generation;
  const currentKeys = keys;
  const rows = await db.items.toArray();
  for (const row of rows) {
    if (epoch !== generation) return;
    await refreshPage(row, epoch, currentKeys);
  }
  let currentWrites: Promise<void>;
  let pending: number;
  let conflicts: number;
  // Include edits queued while stored snapshots were being decrypted.
  do {
    currentWrites = writes;
    await currentWrites.catch(() => {});
    pending = await pendingCount();
    conflicts = await conflictCount();
  } while (currentWrites !== writes);
  if (epoch !== generation) return;
  const ids = new Set([...rows.map((row) => row.id), ...pageDocuments.keys()]);
  const items = [...ids].flatMap((id) => {
    const page = pageDocuments.get(id);
    return page && !crdt.pageDeleted(page) ? [crdt.readPage(page)] : [];
  });
  const selected = useVault.getState().selected;
  set({
    items: pageHierarchy(items),
    selected: selected ?? items[0]?.id ?? null,
    pending,
    conflicts,
  });
}
export function initialize() {
  return (initializing ??= initializeVault().finally(() => {
    initializing = undefined;
  }));
}
function isOfflineOrUnauthenticated(error: unknown) {
  return error instanceof TypeError || (error instanceof ApiError && error.status === 401);
}
async function initializeVault() {
  const bundle = await db.bundle();
  if (useVault.getState().phase !== "open") set({ bundle, phase: bundle ? "locked" : "setup" });
  try {
    const me = await request<{ approved: boolean; userId: string; deviceId: string }>("/me");
    if (bundle && bundle.id !== me.userId) throw new Error("アカウントと保管庫が一致しません");
    set({ cloud: true, approved: me.approved, deviceId: me.deviceId });
    if (me.approved) {
      await syncNow();
    }
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) clearCloudSession();
    if (!isOfflineOrUnauthenticated(error)) report(error);
  }
}
export async function createVault(password: string) {
  const epoch = lockGeneration;
  await acquireEditor(epoch);
  let createdKeys: Unlocked | undefined;
  let page: PageDocument | undefined;
  try {
    const existing = await db.bundle();
    assertNotLocked(epoch);
    if (existing) {
      set({ bundle: existing, phase: "locked" });
      throw new Error("保管庫は既に作成されています。マスターパスワードで解除してください");
    }
    const result = await setup(password);
    createdKeys = result.keys;
    assertNotLocked(epoch);
    crdt = await import("./page-crdt.client");
    const workspaces = await workspaceState(result.bundle, result.keys, await cachedWorkspaces());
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
    page = crdt.loadPage(welcome, welcome.id);
    const vault = result.bundle.vaults[0];
    const encrypted = await encryptItem(
      result.keys.get(vault.id)!,
      vault.id,
      vault.keyVersion,
      welcome.id,
      crdt.snapshotPage(page),
    );
    // Commit keys and initial content together before exposing an editable vault.
    assertNotLocked(epoch);
    await db.transaction("rw", [db.meta, db.items, db.queue, db.revisions], async () => {
      await db.meta.put({ key: "bundle", value: result.bundle });
      await db.save(encrypted);
    });
    assertNotLocked(epoch);
    keys = result.keys;
    generation++;
    pageDocuments.set(welcome.id, page);
    set({
      bundle: result.bundle,
      phase: "open",
      ...workspaces,
      items: [welcome],
      selected: welcome.id,
      pending: 1,
      error: "",
    });
    return result.recoveryKey;
  } catch (error) {
    createdKeys?.clear();
    page?.doc.destroy();
    if (epoch === lockGeneration) releaseEditor();
    throw error;
  }
}
export async function openVault(password: string, recovery = false) {
  const epoch = lockGeneration;
  const bundle = await db.bundle();
  if (!bundle) return;
  const opened = await unlock(bundle, password, recovery);
  try {
    crdt = await import("./page-crdt.client");
    await acquireEditor(epoch);
    assertNotLocked(epoch);
    keys = opened;
    generation++;
    set({ bundle, phase: "open", error: "" });
    await loadWorkspaces();
    assertNotLocked(epoch);
    try {
      await refresh();
    } catch (error) {
      assertNotLocked(epoch);
      const personalId = personalVault()!.id;
      if (useVault.getState().workspaceId === personalId) throw error;
      generation++;
      clearPages();
      set({ workspaceId: personalId, items: [], selected: null });
      await refresh();
      await db.meta.put({ key: "workspaceId", value: personalId });
      set({
        error:
          "共有ワークスペースを開けなかったため、個人ワークスペースに戻りました。共有メモは削除していません。所有者に確認してください",
      });
    }
    assertNotLocked(epoch);
  } catch (e) {
    opened.clear();
    if (epoch !== lockGeneration) throw e;
    keys.clear();
    clearPages();
    generation++;
    releaseEditor();
    set({ phase: "locked", items: [], selected: null, workspaces: [], workspaceId: null });
    throw e;
  }
}
export async function lockVault(keepEditor = false, broadcast = true) {
  lockGeneration++;
  if (broadcast) lockChannel?.postMessage("lock");
  window.dispatchEvent(new Event("veylo:flush"));
  // A failed save must never prevent clearing decrypted state and releasing the editor lock.
  let pendingWrites: Promise<void>;
  do {
    pendingWrites = writes;
    await pendingWrites.catch(() => {});
  } while (pendingWrites !== writes);
  const unsaved = dirtyPages.size;
  generation++;
  keys.clear();
  clearPages();
  if (!keepEditor) releaseEditor();
  set({
    phase: useVault.getState().bundle ? "locked" : "setup",
    items: [],
    selected: null,
    workspaces: [],
    workspaceId: null,
    error: unsaved
      ? "保存できていない変更がありました。ロックにより保存前の内容は破棄されました。保存済みデータを確認してください。"
      : "",
  });
  window.dispatchEvent(new Event("veylo:locked"));
}
export function save(item: Item, deleted = false) {
  item = structuredClone(item);
  const state = useVault.getState();
  const vault = notesVault();
  const key = vault && keys.get(vault.id);
  const epoch = generation;
  if (!key || !vault || state.phase !== "open")
    return Promise.reject(new Error("保管庫はロックされています"));
  const parsed = itemSchema.safeParse(item);
  if (!parsed.success) throw new Error(parsed.error.issues[0].message);
  item = parsed.data;
  if (!deleted) assertParent(item, state.items);
  const previous = state.items.find((page) => page.id === item.id);
  const sequence = markPageDirty(item.id);
  set({
    items: deleted
      ? state.items.filter((i) => i.id !== item.id)
      : [...state.items.filter((i) => i.id !== item.id), item],
  });
  const write = writes
    .catch(() => {})
    .then(async () => {
      assertOpenGeneration(epoch);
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
      savedPage(item.id, sequence);
      set({ pending: await pendingCount() });
      if (socket) syncInBackground();
    });
  writes = write;
  write.catch(failedSave);
  return write;
}
type PageChanges = Partial<Omit<Item, "id" | "kind">>;
export function updatePage(id: string, changes: PageChanges | ((item: Item) => PageChanges)) {
  const state = useVault.getState();
  if (state.phase !== "open") return Promise.reject(new Error("保管庫はロックされています"));
  const current = state.items.find((item) => item.id === id);
  if (!current) return Promise.reject(new Error("ページが見つかりません"));
  return save({ ...current, ...(typeof changes === "function" ? changes(current) : changes) });
}
export async function retryLocalSaves() {
  window.dispatchEvent(new Event("veylo:flush"));
  let pendingWrites: Promise<void>;
  do {
    pendingWrites = writes;
    await pendingWrites.catch(() => {});
  } while (pendingWrites !== writes);
  for (const id of dirtyPages.keys()) {
    const page = pageDocument(id);
    const item = useVault.getState().items.find((item) => item.id === id) ?? crdt.readPage(page);
    await save(item, crdt.pageDeleted(page));
  }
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
  const sequences = changes.map((page) => markPageDirty(page.id));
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
      assertOpenGeneration(epoch);
      await db.transaction("rw", [db.items, db.queue, db.revisions], async () => {
        for (const page of encrypted) await db.save(page);
      });
      changes.forEach((page, index) => savedPage(page.id, sequences[index]));
      set({ pending: await pendingCount() });
      if (socket) syncInBackground();
    });
  writes = write;
  write.catch(failedSave);
  return write;
}
export function importNotion(data: NotionImport) {
  window.dispatchEvent(new Event("veylo:flush"));
  const epoch = generation;
  const vault = notesVault();
  const key = vault && keys.get(vault.id);
  const assertOpen = () => {
    if (!key || !vault || !isOpenGeneration(epoch))
      throw new Error("保管庫はロックされています。解除してから取り込んでください");
  };
  const write = writes
    .catch(() => {})
    .then(async () => {
      assertOpen();
      const pages = await persistNotionImport(db, data, {
        vault: vault!,
        key: key!,
        getItems: () => useVault.getState().items,
        assertOpen,
      });
      const pending = await pendingCount();
      if (isOpenGeneration(epoch)) {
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
  window.dispatchEvent(new Event("veylo:flush"));
  item = useVault.getState().items.find((current) => current.id === item.id) ?? item;
  for (const child of useVault.getState().items.filter((i) => i.parentId === item.id))
    await save({ ...child, parentId: item.parentId });
  await save(item, true);
  set({ selected: useVault.getState().items.find((i) => i.kind === item.kind)?.id ?? null });
}
function mergeConflictPage(value: unknown, row: LocalItem, remote: PageDocument) {
  const local =
    pageDocuments.get(row.id) ?? crdt.loadPage(value, row.item.revisionId, row.item.deleted);
  try {
    if (!crdt.mergePage(local, remote)) return;
    pageDocuments.set(row.id, local);
    return local;
  } finally {
    if (pageDocuments.get(row.id) !== local) local.doc.destroy();
  }
}
async function mergeConflict(
  conflict: Conflict,
  epoch: number,
  currentKeys: Unlocked,
  vault: NonNullable<ReturnType<typeof notesVault>>,
  key: CryptoKey,
) {
  if (conflict.local.vaultId !== vault.id || epoch !== generation) return;
  const row = await db.items.get(conflict.id);
  if (!row) return;
  const localValue = await decryptItem(itemKey(currentKeys, row.item), row.item);
  const remoteValue = await decryptItem(itemKey(currentKeys, conflict.remote), conflict.remote);
  // Unrelated legacy snapshots retain the existing explicit conflict recovery.
  if (!(localValue as { crdt?: unknown }).crdt || !(remoteValue as { crdt?: unknown }).crdt) return;
  const remote = crdt.loadPage(remoteValue, conflict.remote.revisionId, conflict.remote.deleted);
  try {
    assertPageIdentity(remote, row.id, conflict.remote.deleted, "CRDT の識別情報が不正です");
    const local = mergeConflictPage(localValue, row, remote);
    if (!local) return;
    const encrypted = await encryptItem(
      key,
      vault.id,
      vault.keyVersion,
      row.id,
      crdt.snapshotPage(local),
      crdt.pageDeleted(local),
    );
    if (!isOpenGeneration(epoch)) return;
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
async function mergeConflicts() {
  if (useVault.getState().phase !== "open") return;
  const epoch = generation;
  const currentKeys = keys;
  const vault = notesVault()!;
  const key = currentKeys.get(vault.id)!;
  const merge = writes
    .catch(() => {})
    .then(async () => {
      for (const conflict of await db.conflicts.toArray())
        await mergeConflict(conflict, epoch, currentKeys, vault, key);
    });
  writes = merge;
  await merge;
}

function reportSyncFailure(error: unknown) {
  if (useVault.getState().cloud) set({ syncStatus: "同期を再試行します" });
  // Network failures keep the outbox and use the retry indicator; other failures need a notice.
  if (!(error instanceof TypeError)) report(error);
}
export function syncInBackground() {
  void syncNow().catch(reportSyncFailure);
}
export function syncNow(): Promise<void> {
  if (syncDone) {
    syncAgain = true;
    return syncDone;
  }
  const state = useVault.getState();
  if (!state.cloud || !state.approved || changingWorkspace) return Promise.resolve();
  if (!navigator.onLine)
    return Promise.reject(new TypeError("オフラインです。オンラインに戻ってから同期してください"));
  syncDone = runSync().then(
    () => {
      syncDone = undefined;
      if (syncAgain) return syncNow();
    },
    (error: unknown) => {
      syncDone = undefined;
      throw error;
    },
  );
  return syncDone;
}
function shouldSyncAgain() {
  const state = useVault.getState();
  return syncAgain && state.cloud && state.approved && navigator.onLine && !changingWorkspace;
}
async function syncIteration() {
  syncAgain = false;
  window.dispatchEvent(new Event("veylo:flush"));
  await writes;
  await connectKeys();
  if (useVault.getState().phase !== "open") {
    set({ syncStatus: "保管庫を解除して同期してください" });
    return false;
  }
  await loadWorkspaces(true);
  const currentVaultId = notesVault()!.id;
  const workspaces = await cachedWorkspaces();
  const pendingVaultIds = (await db.queue.toArray()).map((m) => m.item.vaultId);
  const events = realtimeEvents;
  realtimeEvents = [];
  await applyRealtimeEvents(events, currentVaultId);
  for (const vaultId of new Set([currentVaultId, ...pendingVaultIds]))
    await syncVault(vaultId, currentVaultId, workspaces);
  return true;
}
async function upgradeQueuedItems(vaultId: string, version: number) {
  const upgrade = writes.then(async () => {
    const epoch = generation;
    for (const queued of await db.queue.toArray()) {
      if (queued.item.vaultId !== vaultId || queued.item.keyVersion === version) continue;
      if (queued.item.keyVersion > version) throw new Error("鍵バージョンの巻き戻しを検出しました");
      await validateIncomingItem(queued.item);
      const value = await decryptItem(itemKey(keys, queued.item), queued.item);
      const item = await encryptItem(
        keys.get(vaultId)!,
        vaultId,
        version,
        queued.item.id,
        value,
        queued.item.deleted,
      );
      assertOpenGeneration(epoch);
      await db.save(item);
    }
  });
  writes = upgrade.catch(() => {});
  await upgrade;
}
async function uploadPendingAttachment(
  row: { id: string; asset: Attachment; uploaded: number },
  vaultId: string,
  version: number,
) {
  let asset = row.asset;
  if (asset.keyVersion !== version) {
    // A lost upload response may leave an immutable historical file on the server.
    try {
      const existing = attachmentSchema.parse(await request(`/files/${row.id}`));
      if (JSON.stringify(existing) !== JSON.stringify(attachmentSchema.parse(asset)))
        throw new Error("添付データの差し替えを検出しました");
      await db.attachments.update(row.id, { uploaded: 1 });
      return;
    } catch (error) {
      if (!(error instanceof ApiError) || error.status !== 404) throw error;
    }
    const epoch = generation;
    const bytes = await decryptAttachment(keys, asset);
    try {
      asset = await encryptAttachment(keys.get(vaultId)!, vaultId, version, bytes, row.id);
    } finally {
      bytes.fill(0);
    }
    assertOpenGeneration(epoch);
    await db.attachments.put({ ...row, asset });
  }
  await request(`/files/${row.id}`, asset, "PUT");
  await db.attachments.update(row.id, { uploaded: 1 });
}
async function syncVault(vaultId: string, currentVaultId: string, workspaces: Workspace[]) {
  const shared = workspaces.some((w) => w.id === vaultId && w.access && !w.revoked);
  if (vaultId !== personalVault()!.id && !shared) return;
  const version = shared
    ? (workspaces.find((w) => w.id === vaultId)!.keyVersion ?? 1)
    : personalVault()!.keyVersion;
  await upgradeQueuedItems(vaultId, version);

  for (const row of await db.attachments
    .where("uploaded")
    .equals(0)
    .filter((r) => r.asset.vaultId === vaultId)
    .toArray()) {
    await uploadPendingAttachment(row, vaultId, version);
  }

  await synchronize(
    db,
    {
      ...api,
      pull: shared
        ? async (cursor) =>
            pullSchema.parse(await request(`/sync?workspace=${vaultId}&cursor=${cursor}`))
        : api.pull,
      push: (mutation) =>
        socket && vaultId === currentVaultId ? socket.push(mutation) : api.push(mutation),
    },
    vaultId,
    (item) => validateIncomingItem(item, true),
  );
  if (vaultId === currentVaultId) {
    await mergeConflicts();
    await writes;
    if (useVault.getState().phase === "open") await refresh();
  }
}
async function applyRealtimeEvents(events: SyncEvent[], currentVaultId: string) {
  for (const event of events) {
    if (event.item.vaultId !== currentVaultId) throw new Error("不正な保管庫の同期要求です");
    await applySyncEvent(db, event, (item) => validateIncomingItem(item, true));
  }
}
async function runSync() {
  set({ syncStatus: "同期しています…" });
  try {
    do {
      if (!(await syncIteration())) return;
    } while (shouldSyncAgain());
    set({
      syncStatus: (await db.meta.where("key").startsWith("unverified:").count())
        ? "未認証の更新があります。所有者に確認してください"
        : "同期済み",
      pending: await pendingCount(),
      conflicts: await conflictCount(),
    });
  } catch (e) {
    if (e instanceof ApiError && e.status === 401) clearCloudSession();
    else set({ syncStatus: "同期を再試行します" });
    throw e;
  }
}
export async function connect(mode: "register" | "login") {
  await initializing;
  await syncDone?.catch(reportSyncFailure);
  const bundle = await db.bundle();
  const session = await authenticate(mode, bundle);
  const bound = (await db.meta.get("userId"))?.value;
  if ((bound && bound !== session.userId) || (bundle && bundle.id !== session.userId)) {
    await disconnect();
    throw new Error("このローカル保管庫は別のアカウントに接続されています");
  }
  await db.meta.put({ key: "userId", value: session.userId });
  set({ cloud: true, approved: session.approved, deviceId: session.deviceId, error: "" });
  if (!session.approved) return;
  await syncNow();
}
async function saveKeyBundle(bundle: KeyBundle, version?: number) {
  await db.transaction("rw", db.meta, async () => {
    await db.meta.put({ key: "bundle", value: bundle });
    if (version !== undefined) await db.meta.put({ key: "keyVersion", value: version });
  });
}
async function validateRemoteBundle(
  bundle: KeyBundle,
  version: number,
  local: KeyBundle | undefined,
) {
  if (local && bundle.id !== local.id)
    throw new Error(
      "クラウドには別の保管庫があります。新しいブラウザプロファイルでログインしてください",
    );
  const localVersion = Number((await db.meta.get("keyVersion"))?.value ?? 0);
  if (version < localVersion) throw new Error("鍵バージョンの巻き戻しを検出しました");
  const changed = local && JSON.stringify(keyBundleSchema.parse(local)) !== JSON.stringify(bundle);
  if (changed && localVersion > 0 && version === localVersion)
    throw new Error("鍵データの差し替えを検出しました");
}
export async function connectKeys() {
  const remote = await request<{ bundle: KeyBundle | null; version: number }>("/keys");
  const local = await db.bundle();
  if (remote.bundle) {
    remote.bundle = keyBundleSchema.parse(remote.bundle);
    await validateRemoteBundle(remote.bundle, remote.version, local);
    const memory = useVault.getState().bundle;
    const memoryChanged =
      memory && JSON.stringify(keyBundleSchema.parse(memory)) !== JSON.stringify(remote.bundle);
    if (memoryChanged && useVault.getState().phase === "open") await lockVault();
    await saveKeyBundle(remote.bundle, remote.version);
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
    await syncNow();
  }
  return me.approved;
}
export async function verifyMaster(password: string) {
  const b = useVault.getState().bundle;
  if (!b) throw new Error("保管庫がありません");
  (await unlock(b, password)).clear();
}
async function requireKeyChangeCloud() {
  const registered =
    (await db.meta.get("userId"))?.value || (await db.meta.get("keyVersion"))?.value;
  const { cloud, approved } = useVault.getState();
  if ((registered || cloud) && (!cloud || !approved || !navigator.onLine))
    throw new Error(
      "クラウド登録済みの保管庫の鍵変更には、端末管理でログイン・端末承認を行い、オンラインで操作してください",
    );
  return cloud;
}
export async function updatePassword(old: string, password: string, recovery = false) {
  const bundle = useVault.getState().bundle;
  if (!bundle) return;
  const cloud = await requireKeyChangeCloud();
  const next = await changePassword(bundle, old, password, recovery);
  let version: number | undefined;
  if (cloud) {
    await reauthenticate();
    const baseVersion = Number((await db.meta.get("keyVersion"))?.value ?? 0);
    const result = await request<{ version: number }>("/keys", {
      bundle: next,
      baseVersion,
    });
    version = result.version;
  }
  await saveKeyBundle(next, version);
  set({ bundle: next });
}
export async function backup(password: string) {
  window.dispatchEvent(new Event("veylo:flush"));
  await verifyMaster(password);
  await writes;
  assertSaved();
  const bundle = await db.bundle();
  return writeBackup(db, bundle!, keys, loadAttachment);
}
export async function restore(text: string, password: string, recovery = false) {
  const epoch = lockGeneration;
  const existing = await db.bundle();
  const { backup: data, keys: restoredKeys } = await readBackup(text, password, recovery, existing);
  try {
    crdt = await import("./page-crdt.client");
    // Import only missing items: restoring an old backup must never overwrite newer edits.
    await acquireEditor(epoch);
    await restoreMissing(db, data);
    assertNotLocked(epoch);
    keys = restoredKeys;
    generation++;
    set({ bundle: existing ?? data.bundle, phase: "open" });
    await loadWorkspaces();
    await refresh();
    assertNotLocked(epoch);
  } catch (error) {
    restoredKeys.clear();
    if (epoch !== lockGeneration) throw error;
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
  const epoch = generation;
  const rows = await db.revisions.where("itemId").equals(itemId).toArray();
  const result = await Promise.all(
    rows
      // Legacy rows without ordering metadata retain their timestamp fallback.
      .sort(
        (a, b) =>
          (b.version ?? b.baseVersion ?? 0) - (a.version ?? a.baseVersion ?? 0) ||
          Number(a.version !== undefined) - Number(b.version !== undefined) ||
          (b.localOrder ?? 0) - (a.localOrder ?? 0) ||
          b.item.updatedAt - a.item.updatedAt,
      )
      .map(async (r) => ({
        id: r.id,
        date: r.item.updatedAt,
        item: itemSchema.parse(await decryptItem(itemKey(keys, r.item), r.item)),
      })),
  );
  assertOpenGeneration(epoch);
  return result;
}
export async function conflicts() {
  const epoch = generation;
  const result = await Promise.all(
    (await db.conflicts.filter((c) => c.local.vaultId === notesVault()?.id).toArray()).map(
      async (c) => ({
        ...c,
        localItem: itemSchema.parse(await decryptItem(itemKey(keys, c.local), c.local)),
        remoteItem: itemSchema.parse(await decryptItem(itemKey(keys, c.remote), c.remote)),
      }),
    ),
  );
  assertOpenGeneration(epoch);
  return result;
}
async function encryptConflictChoice(
  local: PageDocument,
  choice: "local" | "remote" | "both",
  vault: NonNullable<ReturnType<typeof notesVault>>,
  key: CryptoKey,
) {
  if (choice === "remote") return;
  let copy: PageDocument | undefined;
  try {
    if (choice === "both") {
      const item = crdt.readPage(local);
      const suffix = "（競合コピー）";
      const value = {
        ...item,
        id: crypto.randomUUID(),
        title: `${item.title.slice(0, 300 - suffix.length)}${suffix}`,
        parentId: null,
      };
      copy = crdt.loadPage(value, value.id);
    }
    const page = copy ?? local;
    return await encryptItem(
      key,
      vault.id,
      vault.keyVersion,
      page.id,
      crdt.snapshotPage(page),
      crdt.pageDeleted(page),
    );
  } finally {
    copy?.doc.destroy();
  }
}
async function commitConflict(
  conflict: Conflict,
  row: LocalItem,
  encrypted: EncryptedItem | undefined,
) {
  const id = conflict.id;
  // Authenticate and encrypt both choices before atomically replacing the outbox.
  await db.transaction("rw", [db.items, db.queue, db.conflicts, db.revisions], async () => {
    const current = await db.conflicts.get(id);
    if (
      current?.version !== conflict.version ||
      current.remote.revisionId !== conflict.remote.revisionId ||
      (await db.items.get(id))?.item.revisionId !== row.item.revisionId ||
      dirtyPages.has(id)
    )
      throw new Error("競合が更新されました。内容を確認して再試行してください");
    await db.queue.where("item.id").equals(id).delete();
    await db.items.put({ id, item: conflict.remote, version: conflict.version });
    await db.revisions.put({
      id: conflict.remote.revisionId,
      itemId: id,
      item: conflict.remote,
      version: conflict.version,
    });
    if (encrypted) await db.save(encrypted);
    await db.conflicts.delete(id);
  });
}
async function resolveStoredConflict(
  row: LocalItem,
  conflict: Conflict,
  choice: "local" | "remote" | "both",
  vault: NonNullable<ReturnType<typeof notesVault>>,
  key: CryptoKey,
  epoch: number,
) {
  const id = conflict.id;
  const localValue = await decryptItem(itemKey(keys, row.item), row.item);
  const remoteValue = await decryptItem(itemKey(keys, conflict.remote), conflict.remote);
  const local = crdt.loadPage(localValue, row.item.revisionId, row.item.deleted);
  let remote: PageDocument | undefined;
  try {
    remote = crdt.loadPage(remoteValue, conflict.remote.revisionId, conflict.remote.deleted);
    assertPageIdentity(local, id, row.item.deleted, "CRDT の識別情報が一致しません");
    assertPageIdentity(remote, id, conflict.remote.deleted, "CRDT の識別情報が一致しません");
    const encrypted = await encryptConflictChoice(local, choice, vault, key);
    assertOpenGeneration(epoch);
    await commitConflict(conflict, row, encrypted);
    // Explicit selection discards the other branch, including its in-memory CRDT.
    if (!dirtyPages.has(id)) {
      pageDocuments.get(id)?.doc.destroy();
      pageDocuments.delete(id);
    }
  } finally {
    local.doc.destroy();
    remote?.doc.destroy();
  }
}
export async function resolve(id: string, choice: "local" | "remote" | "both") {
  window.dispatchEvent(new Event("veylo:flush"));
  const epoch = generation;
  const vault = notesVault();
  const key = vault && keys.get(vault.id);
  const write = writes.then(async () => {
    const conflict = await db.conflicts.get(id);
    if (!conflict) return;
    if (!vault || !key || !isOpenGeneration(epoch)) throw new Error("保管庫はロックされています");
    assertSaved();
    if (conflict.local.vaultId !== vault.id || conflict.remote.vaultId !== vault.id)
      throw new Error("競合の保管庫が一致しません");
    const row = await db.items.get(id);
    if (!row) throw new Error("ページが見つかりません");
    await resolveStoredConflict(row, conflict, choice, vault, key, epoch);
  });
  writes = write.catch(() => {});
  await write;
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
function attachmentMimeType(bytes: Uint8Array) {
  const png = [137, 80, 78, 71].every((byte, index) => bytes[index] === byte);
  const jpeg = [255, 216, 255].every((byte, index) => bytes[index] === byte);
  const gif = new TextDecoder().decode(bytes.subarray(0, 6)).match(/^GIF8[79]a$/);
  const webp =
    new TextDecoder().decode(bytes.subarray(0, 4)) === "RIFF" &&
    new TextDecoder().decode(bytes.subarray(8, 12)) === "WEBP";
  return png
    ? "image/png"
    : jpeg
      ? "image/jpeg"
      : gif
        ? "image/gif"
        : webp
          ? "image/webp"
          : "application/octet-stream";
}
export async function attachmentUrl(value: string) {
  const epoch = generation;
  if (!/^veylo-file:[0-9a-f-]{36}$/.test(value))
    throw new Error("外部ファイルの自動読み込みは無効です");
  const asset = await loadAttachment(value.slice("veylo-file:".length));
  const bytes = await decryptAttachment(keys, asset);
  assertOpenGeneration(epoch);
  const type = attachmentMimeType(bytes);
  const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type }));
  attachmentUrls.add(url);
  return url;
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
  let epoch = lockGeneration;
  const bundle = useVault.getState().bundle!;
  const cloud = await requireKeyChangeCloud();
  window.dispatchEvent(new Event("veylo:flush"));
  await writes;
  assertSaved();
  assertNotLocked(epoch);
  epoch++;
  await lockVault(true);
  assertNotLocked(epoch);
  set({ phase: "loading" });
  let opened: Unlocked | undefined;
  try {
    const next = await rotateVault(bundle, vaultId, password, recoveryKey);
    assertNotLocked(epoch);
    let version: number | undefined;
    if (cloud) {
      await reauthenticate();
      const baseVersion = Number((await db.meta.get("keyVersion"))?.value);
      const result = await request<{ version: number }>("/keys", {
        bundle: next,
        baseVersion,
      });
      version = result.version;
    }
    await saveKeyBundle(next, version);
    opened = await unlock(next, password);
    assertNotLocked(epoch);
    const vault = next.vaults.find((v) => v.id === vaultId)!;
    for (const row of await db.items.toArray())
      if (row.item.vaultId === vaultId) {
        assertNotLocked(epoch);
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
    assertNotLocked(epoch);
    keys = opened;
    generation++;
    set({ bundle: next, phase: "open" });
    await loadWorkspaces();
    await refresh();
    await syncNow();
    assertNotLocked(epoch);
  } catch (error) {
    opened?.clear();
    if (epoch !== lockGeneration) throw error;
    keys.clear();
    clearPages();
    generation++;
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
export async function disconnect(all = false) {
  await initializing;
  await syncDone?.catch(reportSyncFailure);
  if (all) await reauthenticate();
  await request(all ? "/sessions/revoke" : "/logout", {});
  clearCloudSession();
}
function clearCloudSession() {
  socket?.close();
  socket = undefined;
  realtimeEvents = [];
  set({ cloud: false, approved: false, deviceId: undefined, syncStatus: "この端末に保存" });
}

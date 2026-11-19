import { prosemirrorToYXmlFragment } from "y-prosemirror";
import { recordSchema, requireValue, encryptedItemSchema, idSchema } from "@veylo/shared";
import * as Y from "yjs";
import { BlockNoteEditor } from "@blocknote/core";
import { _blocksToProsemirrorNode, yXmlFragmentToBlocks } from "@blocknote/core/yjs";
import { itemSchema, type Item } from "@veylo/core";
import { decode, encode } from "@veylo/crypto";
export interface PageDocument {
  doc: Y.Doc;
  id: string;
  base: string;
  storedRevision?: string;
}
let converter: BlockNoteEditor | undefined;
const maxContentLength = requireValue(encryptedItemSchema.shape.content.shape.data.maxLength);
const itemFields = itemSchema.keyof().options;
const editor = () => (converter ??= BlockNoteEditor.create());
const equal = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const identify = (blocks: unknown[], path: string): unknown[] =>
  blocks.map((value, i) => {
    const block = recordSchema.parse(value);
    const id = `${path}-${i}`;
    return {
      ...block,
      id: block.id ?? id,
      ...(Array.isArray(block.children) ? { children: identify(block.children, id) } : {}),
    };
  });
function isDocumentNode(value: unknown): value is ReturnType<typeof _blocksToProsemirrorNode> {
  return value instanceof editor().prosemirrorState.doc.constructor;
}
function writeBody(page: PageDocument, blocks: unknown[]) {
  const input = identify(blocks.length ? blocks : [{ type: "paragraph", content: [] }], page.id); // BlockNote accepts legacy partial blocks; its parser materializes a validated ProseMirror node.
  const parsed: unknown = Reflect.apply(_blocksToProsemirrorNode, undefined, [editor(), input]);
  if (!isDocumentNode(parsed)) throw new Error("ページ本文の形式が不正です");
  prosemirrorToYXmlFragment(parsed, page.doc.getXmlFragment("body"));
}
export function readPage(page: PageDocument): Item {
  const fields = page.doc.getMap("page").toJSON();
  if (fields.richText)
    fields.blocks = yXmlFragmentToBlocks(editor(), page.doc.getXmlFragment("body"));
  const item = itemSchema.parse(fields);
  if (item.id !== page.id) throw new Error("CRDT のページIDが一致しません");
  return item;
}
function assertSnapshotState(
  state: unknown,
): asserts state is { v: 1; base: string; state: string } {
  if (
    !state ||
    typeof state !== "object" ||
    !("v" in state) ||
    !("base" in state) ||
    !("state" in state)
  )
    throw new Error("CRDT の形式が不正です");
  if (state.v !== 1 || !idSchema.safeParse(state.base).success || !validSnapshotBytes(state.state))
    throw new Error("CRDT の形式が不正です");
}
function validSnapshotBytes(state: unknown): state is string {
  return (
    typeof state === "string" && state.length <= maxContentLength && /^[A-Za-z0-9_-]+$/.test(state)
  );
}
export function loadPage(value: unknown, revisionId: string, deleted = false): PageDocument {
  const item = itemSchema.parse(value);
  const state: unknown = recordSchema.parse(value).crdt;
  const doc = new Y.Doc();
  let base = revisionId;
  try {
    if (state !== undefined) {
      assertSnapshotState(state);
      base = state.base;
      Y.applyUpdate(doc, decode(state.state), "remote"); // Wire values are full snapshots; unresolved operations could poison a later merge.
      if (doc.store.pendingStructs || doc.store.pendingDs)
        throw new Error("CRDT の依存する履歴が欠落しています");
    } else {
      // All devices migrating the same legacy revision must share the same seed operations.
      const clientId = doc.clientID;
      doc.clientID = 0;
      doc.transact(() => {
        const fields = doc.getMap("page");
        for (const [candidateKey, candidateValue] of Object.entries(item))
          fields.set(candidateKey, candidateValue);
        fields.set("deleted", deleted);
        writeBody({ doc, id: item.id, base: revisionId }, item.blocks);
      });
      doc.clientID = clientId;
    }
    const page = { doc, id: item.id, base };
    if (!equal(readPage(page), item)) throw new Error("CRDT とページ本文が一致しません");
    return page;
  } catch (error) {
    doc.destroy();
    throw error;
  }
}
export function pageDeleted(page: PageDocument) {
  return page.doc.getMap("page").get("deleted") === true;
}
export function snapshotPage(page: PageDocument) {
  return {
    ...readPage(page),
    crdt: { v: 1, base: page.base, state: encode(Y.encodeStateAsUpdate(page.doc)) },
  };
}
export function prepareBody(page: PageDocument) {
  if (page.doc.getMap("page").get("richText")) return;
  page.doc.getMap("page").set("richText", true);
}
export function editPage(page: PageDocument, item: Item, previous?: Item, deleted = false) {
  page.doc.transact(() => {
    const fields = page.doc.getMap("page");
    for (const key of itemFields) {
      const value = item[key];
      if (previous && equal(previous[key], value)) continue;
      if (key === "blocks" && !equal(readPage(page).blocks, value)) writeBody(page, item.blocks);
      if ((key !== "blocks" || !fields.get("richText")) && !equal(fields.get(key), value))
        fields.set(key, value);
    } // Deleting a page must not be undone by an offline content edit.
    if (deleted) fields.set("deleted", true);
  });
}
export function mergePage(local: PageDocument, remote: PageDocument) {
  if (local.id !== remote.id || local.base !== remote.base) return false;
  const update = Y.encodeStateAsUpdate(remote.doc);
  const candidate = loadPage(snapshotPage(local), local.base);
  try {
    Y.applyUpdate(candidate.doc, update, "remote"); // AES-GCM adds a 16-byte tag before the full JSON snapshot is base64 encoded.
    if (
      new TextEncoder().encode(JSON.stringify(snapshotPage(candidate))).length + 16 >
      (maxContentLength * 3) / 4
    )
      throw new Error("CRDT のページが大きすぎます。複数のページに分けてください");
  } finally {
    candidate.doc.destroy();
  }
  Y.applyUpdate(local.doc, update, "remote");
  return true;
}

import { BlockNoteEditor } from "@blocknote/core";
import { _blocksToProsemirrorNode, yXmlFragmentToBlocks } from "@blocknote/core/yjs";
import * as v from "valibot";
import { prosemirrorToYXmlFragment } from "y-prosemirror";
import * as Y from "yjs";
import { editorSchema } from "@/application/pages/editor-schema.client";
import { EDITOR_TABLE_OPTIONS } from "@/application/pages/table-utils";
import { itemSchema, type Item } from "@veylo/core";
import {
  compressBytes,
  decode,
  decompressBytes,
  encode,
  encodeItemPayload,
  MAX_ITEM_PLAINTEXT_BYTES,
} from "@veylo/crypto";
import { recordSchema, encryptedItemSchema, idSchema, isRecord } from "@veylo/shared";
export interface PageDocument {
  doc: Y.Doc;
  id: string;
  base: string;
  storedRevision?: string;
}
let converter: typeof editorSchema.BlockNoteEditor | undefined;
const maxContentLength =
  encryptedItemSchema.pipe[1].entries.content.pipe[1].entries.data.pipe[1].requirement;
const itemFields = v.keyof(itemSchema.pipe[1]).options;
const editor = () =>
  (converter ??= BlockNoteEditor.create({ schema: editorSchema, tables: EDITOR_TABLE_OPTIONS }));
const equal = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const identify = (blocks: unknown[], path: string): unknown[] =>
  blocks.map((value, i) => {
    const block = v.parse(recordSchema, value);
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
function readPageBlocks(page: PageDocument) {
  const fields = page.doc.getMap("page");
  if (fields.get("richText")) {
    return yXmlFragmentToBlocks(editor(), page.doc.getXmlFragment("body"));
  }
  return fields.get("blocks");
}
export function readPage(page: PageDocument): Item {
  const fields = page.doc.getMap("page").toJSON();
  if (fields.richText) {
    fields.blocks = yXmlFragmentToBlocks(editor(), page.doc.getXmlFragment("body"));
  }
  const item = v.parse(itemSchema, fields);
  if (item.id !== page.id) throw new Error("CRDT のページIDが一致しません");
  return item;
}
function assertSnapshotState(
  state: unknown,
): asserts state is { v: 1 | 2; base: string; state: string } {
  if (!isRecord(state)) throw new Error("CRDT の形式が不正です");
  const { v: version, base, state: bytes } = state;
  if (
    (version !== 1 && version !== 2) ||
    !v.safeParse(idSchema, base).success ||
    !validSnapshotBytes(bytes)
  ) {
    throw new Error("CRDT の形式が不正です");
  }
}
function validSnapshotBytes(state: unknown): state is string {
  return (
    typeof state === "string" && state.length <= maxContentLength && /^[A-Za-z0-9_-]+$/.test(state)
  );
}
function applySnapshotState(doc: Y.Doc, state: { v: 1 | 2; state: string }) {
  const bytes = decode(state.state);
  if (state.v === 1) {
    Y.applyUpdate(doc, bytes, "remote");
    return;
  }
  const raw = decompressBytes(bytes, MAX_ITEM_PLAINTEXT_BYTES);
  try {
    Y.applyUpdateV2(doc, raw, "remote");
  } finally {
    raw.fill(0);
  }
}
// Only block props evolve with the editor schema. Keep IDs, content and page fields exact.
const blockProps = new Map(
  Object.entries(editorSchema.blockSchema).map(([type, config]) => [
    type,
    Object.entries<{ default: unknown }>(config.propSchema),
  ]),
);
function normalizeBlockProps(block: unknown): unknown {
  if (!isRecord(block) || typeof block.type !== "string") return block;
  const schema = blockProps.get(block.type);
  const props = block.props;
  if (!schema || !isRecord(props)) return block;
  return {
    ...block,
    props: Object.fromEntries(
      schema.map(([key, spec]) => [key, Object.hasOwn(props, key) ? props[key] : spec.default]),
    ),
    ...(Array.isArray(block.children) ? { children: block.children.map(normalizeBlockProps) } : {}),
  };
}
export function loadPage(value: unknown, revisionId: string, deleted = false): PageDocument {
  const item = v.parse(itemSchema, value);
  const state: unknown = v.parse(recordSchema, value).crdt;
  const doc = new Y.Doc();
  let base = revisionId;
  try {
    if (state !== undefined) {
      assertSnapshotState(state);
      base = state.base;
      applySnapshotState(doc, state); // Wire values are full snapshots; unresolved operations could poison a later merge.
      if (doc.store.pendingStructs || doc.store.pendingDs) {
        throw new Error("CRDT の依存する履歴が欠落しています");
      }
    } else {
      // All devices migrating the same legacy revision must share the same seed operations.
      const clientId = doc.clientID;
      doc.clientID = 0;
      doc.transact(() => {
        const fields = doc.getMap("page");
        for (const [candidateKey, candidateValue] of Object.entries(item)) {
          fields.set(candidateKey, candidateValue);
        }
        fields.set("deleted", deleted);
        writeBody({ doc, id: item.id, base: revisionId }, item.blocks);
      });
      doc.clientID = clientId;
    }
    const page = { doc, id: item.id, base };
    const current = readPage(page);
    if (
      !equal(current, item) &&
      (!doc.getMap("page").get("richText") ||
        !equal(current, { ...item, blocks: item.blocks.map(normalizeBlockProps) }))
    ) {
      throw new Error("CRDT とページ本文が一致しません");
    }
    return page;
  } catch (error) {
    doc.destroy();
    throw error;
  }
}
export function pageDeleted(page: PageDocument) {
  return page.doc.getMap("page").get("deleted") === true;
}
function snapshotState(page: PageDocument) {
  // Direct saves skip loadPage, so enforce its size limits before persistence.
  const raw = Y.encodeStateAsUpdateV2(page.doc);
  if (raw.byteLength > MAX_ITEM_PLAINTEXT_BYTES) return;
  const state = encode(compressBytes(raw));
  if (state.length <= maxContentLength) return state;
}

// A state vector alone misses deletion-only transactions.
export function matchesSnapshot(page: PageDocument, value: ReturnType<typeof snapshotPage>) {
  return (
    page.id === value.id &&
    page.base === value.crdt.base &&
    snapshotState(page) === value.crdt.state
  );
}
export function snapshotPage(page: PageDocument) {
  const item = readPage(page);
  const state = snapshotState(page);
  if (!state) throw new Error("CRDT のページが大きすぎます。複数のページに分けてください");
  return {
    ...item,
    crdt: {
      v: 2 as const,
      base: page.base,
      state,
    },
  };
}
export function clonePage(page: PageDocument): PageDocument {
  const doc = new Y.Doc();
  try {
    Y.applyUpdateV2(doc, Y.encodeStateAsUpdateV2(page.doc), "remote");
    return { doc, id: page.id, base: page.base };
  } catch (error) {
    doc.destroy();
    throw error;
  }
}
export function prepareBody(page: PageDocument) {
  const fields = page.doc.getMap("page");
  if (fields.get("richText") && !fields.has("blocks")) return;
  page.doc.transact(() => {
    fields.set("richText", true);
    if (fields.has("blocks")) fields.delete("blocks");
  });
}
export function editPage(page: PageDocument, item: Item, previous?: Item, deleted = false) {
  page.doc.transact(() => {
    const fields = page.doc.getMap("page");
    for (const key of itemFields) {
      const value = item[key];
      if (previous && equal(previous[key], value)) continue;
      if (key === "blocks" && !equal(readPageBlocks(page), value)) writeBody(page, item.blocks);
      if ((key !== "blocks" || !fields.get("richText")) && !equal(fields.get(key), value)) {
        fields.set(key, value);
      }
    } // Deleting a page must not be undone by an offline content edit.
    if (deleted) {
      fields.set("deleted", true);
      fields.set("deletedAt", Date.now());
    }
  });
}
function assertSnapshotFits(page: PageDocument) {
  const payload = encodeItemPayload(snapshotPage(page));
  try {
    // AES-GCM adds a 16-byte tag before the payload is base64url encoded.
    if (payload.byteLength + 16 > (maxContentLength * 3) / 4) {
      throw new Error("CRDT のページが大きすぎます。複数のページに分けてください");
    }
  } finally {
    payload.fill(0);
  }
}
export function mergePage(local: PageDocument, remote: PageDocument) {
  if (local.id !== remote.id || local.base !== remote.base) return false;
  const update = Y.encodeStateAsUpdateV2(remote.doc);
  const candidate = clonePage(local);
  try {
    Y.applyUpdateV2(candidate.doc, update, "remote");
    assertSnapshotFits(candidate);
  } finally {
    candidate.doc.destroy();
  }
  Y.applyUpdateV2(local.doc, update, "remote");
  return true;
}

export { applyComment, readThreads } from "./page-comments.client";
export {
  applyTextSuggestion,
  readSuggestions,
  resolveSuggestions,
  type PageSuggestion,
  type SuggestionReviewChange,
} from "./page-suggestions.client";

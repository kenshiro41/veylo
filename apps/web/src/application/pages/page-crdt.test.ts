import * as fc from "fast-check";
import { afterEach, describe, expect, it, onTestFinished } from "vite-plus/test";
import * as Y from "yjs";
import {
  type PageDocument,
  applyComment,
  readThreads,
  clonePage,
  editPage,
  loadPage,
  matchesSnapshot,
  mergePage,
  pageDeleted,
  prepareBody,
  readPage,
  snapshotPage,
} from "@/application/pages/page-crdt.client";
import { createItem } from "@veylo/core";
import {
  MAX_ITEM_PLAINTEXT_BYTES,
  compressBytes,
  decode,
  decryptItem,
  decompressBytes,
  encode,
  encryptItem,
} from "@veylo/crypto";
import { isRecord } from "@veylo/shared";
import { requireValue } from "../../../../../tests/fixtures/required";
const documents: PageDocument[] = [];
const load = (...args: Parameters<typeof loadPage>) => {
  const page = loadPage(...args);
  documents.push(page);
  return page;
};
afterEach(() => {
  for (const page of documents.splice(0)) page.doc.destroy();
});
function text(page: PageDocument) {
  const find = (node: Y.XmlFragment | Y.XmlElement): Y.XmlText | undefined => {
    for (const child of node.toArray()) {
      if (child instanceof Y.XmlText) return child;
      if (child instanceof Y.XmlElement) {
        const found = find(child);
        if (found) return found;
      }
    }
  };
  return requireValue(find(page.doc.getXmlFragment("body")));
}
function forks() {
  const item = {
    ...createItem(),
    blocks: [{ id: "paragraph", type: "paragraph", content: "base" }],
  };
  const original = load(item, crypto.randomUUID());
  prepareBody(original);
  const snapshot = snapshotPage(original);
  return [load(snapshot, original.base), load(snapshot, original.base)];
}
it("distinguishes a deletion from the captured editor state even with unchanged clocks", () => {
  const [page, peer] = forks();
  const captured = snapshotPage(page);
  expect(matchesSnapshot(page, captured)).toBe(true);
  expect(matchesSnapshot({ ...page, base: crypto.randomUUID() }, captured)).toBe(false);
  text(peer).delete(0, 1);
  mergePage(page, peer);
  expect(matchesSnapshot(page, captured)).toBe(false);
});
it("converges concurrent character edits and independent page fields in either delivery order", () => {
  const [a, b] = forks();
  text(a).insert(0, "A");
  text(b).insert(4, "B");
  editPage(a, { ...readPage(a), title: "new title" });
  editPage(b, { ...readPage(b), favorite: true, locked: true });
  mergePage(a, b);
  mergePage(b, a);
  expect(readPage(a)).toStrictEqual(readPage(b));
  expect(readPage(a)).toMatchObject({ title: "new title", favorite: true, locked: true });
  expect(text(a).toString()).toBe("AbaseB");
  mergePage(a, b);
  expect(text(a).toString()).toBe("AbaseB");
});
function markLegacyMediaShowPreview(doc: Y.Doc, type: string) {
  for (const node of doc.getXmlFragment("body").createTreeWalker(() => true)) {
    if (node instanceof Y.XmlElement && node.nodeName === type) {
      node.setAttribute("showPreview", "true");
    }
  }
}

function readLegacyMediaBlock(blocks: readonly unknown[]) {
  const [block] = blocks;
  if (!isRecord(block) || !isRecord(block.props)) throw new Error("Missing media block");
  const props: Record<string, unknown> = { ...block.props, showPreview: true };
  return { block, props };
}

it.for(["image", "video", "audio"])(
  "opens legacy %s previews without relaxing snapshot integrity",
  (type) => {
    const page = load(
      {
        ...createItem(),
        blocks: [{ type, props: { url: "veylo-file:original" } }],
      },
      crypto.randomUUID(),
    );
    prepareBody(page);
    markLegacyMediaShowPreview(page.doc, type);
    const snapshot = snapshotPage(page);
    const { block, props } = readLegacyMediaBlock(snapshot.blocks);
    const legacy = { ...snapshot, blocks: [{ ...block, props }] };
    expect(snapshotPage(load(legacy, page.base))).toStrictEqual(snapshot);
    const { caption, ...withoutDefault } = props;
    expect(caption).toBe("");
    expect(
      readPage(load({ ...legacy, blocks: [{ ...block, props: withoutDefault }] }, page.base)),
    ).toStrictEqual(readPage(page));
    for (const forged of [
      { ...legacy, locked: true },
      { ...legacy, blocks: [{ ...block, props: { ...props, url: "veylo-file:changed" } }] },
      { ...legacy, blocks: [{ ...block, props, content: "injected" }] },
    ]) {
      expect(() => load(forged, page.base)).toThrow("CRDT とページ本文が一致しません");
    }
  },
);
it("retains CRDT history across encrypted snapshot reloads and later offline edits", async () => {
  const [a, b] = forks();
  const vaultId = crypto.randomUUID();
  const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, [
    "encrypt",
    "decrypt",
  ]);
  text(a).delete(0, 1);
  const encrypted = await encryptItem(key, vaultId, 1, a.id, snapshotPage(a));
  const reopened = load(await decryptItem(key, encrypted), encrypted.revisionId);
  text(b).insert(4, " offline");
  const offline = await encryptItem(key, vaultId, 1, b.id, snapshotPage(b));
  mergePage(reopened, load(await decryptItem(key, offline), offline.revisionId));
  mergePage(b, reopened);
  expect(text(reopened).toString()).toBe("ase offline");
  expect(readPage(reopened)).toStrictEqual(readPage(b));
});
it("migrates the same legacy revision on two devices without duplicating its initial blocks", () => {
  const item = { ...createItem(), blocks: [{ type: "paragraph", content: "legacy" }] };
  const revision = crypto.randomUUID();
  const a = load(item, revision);
  const b = load(item, revision);
  prepareBody(a);
  prepareBody(b);
  text(a).insert(0, "A");
  text(b).insert(6, "B");
  mergePage(a, b);
  mergePage(b, a);
  expect(text(a).toString()).toBe("AlegacyB");
  expect(readPage(a).blocks).toHaveLength(1);
  expect(readPage(a)).toStrictEqual(readPage(b));
});
it("preserves page deletion when another device edits its text offline", () => {
  const [a, b] = forks();
  editPage(a, readPage(a), undefined, true);
  text(b).insert(4, " offline");
  mergePage(a, b);
  mergePage(b, a);
  expect(pageDeleted(a)).toBe(true);
  expect(pageDeleted(b)).toBe(true);
  expect(text(a).toString()).toBe("base offline");
});
it("converges conflicting metadata and supports explicit programmatic body replacement", () => {
  const [a, b] = forks();
  editPage(a, {
    ...readPage(a),
    title: "a",
    blocks: [{ id: "paragraph", type: "paragraph", content: "replacement" }],
  });
  editPage(b, { ...readPage(b), title: "b" });
  mergePage(a, b);
  mergePage(b, a);
  expect(readPage(a)).toStrictEqual(readPage(b));
  expect(text(a).toString()).toBe("replacement");
});
it("rejects unrelated pages, incompatible legacy bases, and tampered CRDT state", () => {
  const [a] = forks();
  const before = snapshotPage(a);
  expect(mergePage(a, load(createItem(), crypto.randomUUID()))).toBe(false);
  expect(mergePage(a, load(readPage(a), crypto.randomUUID()))).toBe(false);
  expect(snapshotPage(a)).toStrictEqual(before);
  expect(() => load({ ...before, id: crypto.randomUUID() }, a.base)).toThrow("ID");
  expect(() => load({ ...before, title: "forged" }, a.base)).toThrow("一致");
  expect(() => load({ ...before, crdt: { ...before.crdt, v: 3 } }, a.base)).toThrow("形式");
});
it.for([
  { kind: "operations", mutate: (hidden: Y.Doc) => hidden.getText("hidden").insert(4, "later") },
  { kind: "deletions", mutate: (hidden: Y.Doc) => hidden.getText("hidden").delete(0, 4) },
])("rejects hidden pending CRDT $kind in a full snapshot", ({ mutate }) => {
  const [page] = forks();
  const before = snapshotPage(page);
  const hidden = new Y.Doc();
  onTestFinished(() => hidden.destroy());
  hidden.getText("hidden").insert(0, "seed");
  const vector = Y.encodeStateVector(hidden);
  mutate(hidden);
  const mergedV2 = Y.mergeUpdatesV2([
    decompressBytes(decode(before.crdt.state)),
    Y.encodeStateAsUpdateV2(hidden, vector),
  ]);
  const state = encode(compressBytes(mergedV2));
  expect(() => load({ ...before, crdt: { ...before.crdt, state } }, page.base)).toThrow(
    "CRDT の依存する履歴が欠落しています",
  );
  const v1Doc = new Y.Doc();
  Y.applyUpdateV2(v1Doc, decompressBytes(decode(before.crdt.state)));
  const v1State = encode(
    Y.mergeUpdates([Y.encodeStateAsUpdate(v1Doc), Y.encodeStateAsUpdate(hidden, vector)]),
  );
  v1Doc.destroy();
  expect(() =>
    load({ ...before, crdt: { ...before.crdt, v: 1, state: v1State } }, page.base),
  ).toThrow("CRDT の依存する履歴が欠落しています");
  expect(snapshotPage(page)).toStrictEqual(before);
});
it.for([
  { label: "null", expectedError: "CRDT の形式が不正です", makeCrdt: () => null },
  {
    label: "AA",
    expectedError: "圧縮データの展開に失敗しました",
    makeCrdt: (before: ReturnType<typeof snapshotPage>) => ({ ...before.crdt, state: "AA" }),
  },
  {
    label: "AAAA",
    expectedError: "圧縮データの展開に失敗しました",
    makeCrdt: (before: ReturnType<typeof snapshotPage>) => ({ ...before.crdt, state: "AAAA" }),
  },
  {
    label: "oversized",
    expectedError: "CRDT の形式が不正です",
    makeCrdt: (before: ReturnType<typeof snapshotPage>) => ({
      ...before.crdt,
      state: "A".repeat(1_000_001),
    }),
  },
])(
  "rejects malformed, truncated and oversized CRDT states ($label) without changing the open page",
  ({ makeCrdt, expectedError }) => {
    const [page] = forks();
    const before = snapshotPage(page);
    expect(() => load({ ...before, crdt: makeCrdt(before) }, page.base)).toThrow(expectedError);
    expect(snapshotPage(page)).toStrictEqual(before);
  },
);
function randomToken(bytes: number) {
  const raw = new Uint8Array(bytes);
  for (let offset = 0; offset < bytes; offset += 65_536) {
    crypto.getRandomValues(raw.subarray(offset, Math.min(offset + 65_536, bytes)));
  }
  return encode(raw);
}
it("rejects a compressible snapshot that exceeds the decompression limit", () => {
  const page = load(createItem(), crypto.randomUUID());
  page.doc.getText("extra").insert(0, "x".repeat(MAX_ITEM_PLAINTEXT_BYTES));
  expect(() => snapshotPage(page)).toThrow("大きすぎ");
});
it("rejects a merge exceeding the encrypted snapshot limit before changing the live document", () => {
  const [a, b] = forks();
  a.doc.getMap("extra").set("a", randomToken(400_000));
  b.doc.getMap("extra").set("b", randomToken(400_000));
  const before = snapshotPage(a);
  expect(() => mergePage(a, b)).toThrow("大きすぎ");
  expect(snapshotPage(a)).toStrictEqual(before);
});
it("rejects a merge exceeding MAX_ITEM_PLAINTEXT_BYTES even when compressible", () => {
  const [a, b] = forks();
  const half = Math.ceil(MAX_ITEM_PLAINTEXT_BYTES / 2) + 100_000;
  editPage(a, {
    ...readPage(a),
    blocks: [{ id: "big-a", type: "paragraph", content: "a".repeat(half) }],
  });
  editPage(b, {
    ...readPage(b),
    blocks: [{ id: "big-b", type: "paragraph", content: "b".repeat(half) }],
  });
  const before = snapshotPage(a);
  expect(() => mergePage(a, b)).toThrow("大きすぎ");
  expect(snapshotPage(a)).toStrictEqual(before);
});
it("converges large repetitive concurrent edits under v2 compression and encrypted round-trip", async () => {
  const [a, b] = forks();
  text(a).insert(0, "あ".repeat(65_000));
  text(b).insert(4, "い".repeat(65_000));
  mergePage(a, b);
  mergePage(b, a);
  expect(readPage(a)).toStrictEqual(readPage(b));
  const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, [
    "encrypt",
    "decrypt",
  ]);
  const encrypted = await encryptItem(key, crypto.randomUUID(), 1, a.id, snapshotPage(a));
  expect(encrypted.content.data.length).toBeLessThan(20_000);
  const reopened = load(await decryptItem(key, encrypted), encrypted.revisionId);
  expect(readPage(reopened)).toStrictEqual(readPage(a));
});
it("loads legacy v1 snapshots and converges with v2 updates in either order", () => {
  const item = {
    ...createItem(),
    blocks: [{ id: "paragraph", type: "paragraph", content: "shared" }],
  };
  const v1Seed = load(item, item.id);
  prepareBody(v1Seed);
  const v1Snapshot = {
    ...readPage(v1Seed),
    crdt: { v: 1 as const, base: v1Seed.base, state: encode(Y.encodeStateAsUpdate(v1Seed.doc)) },
  };
  const fromV1 = load(v1Snapshot, v1Seed.base);
  const fromV2 = load(snapshotPage(v1Seed), v1Seed.base);
  text(fromV1).insert(0, "V1-");
  text(fromV2).insert(6, "-V2");
  const v2After = load(snapshotPage(fromV2), v1Seed.base);
  expect(mergePage(fromV1, v2After)).toBe(true);
  expect(mergePage(v2After, load(snapshotPage(fromV1), v1Seed.base))).toBe(true);
  expect(text(fromV1).toString()).toBe("V1-shared-V2");
  expect(readPage(fromV1)).toStrictEqual(readPage(v2After));
});
it("removes duplicate blocks map entry in prepareBody while converging with legacy edits", () => {
  const item = { ...createItem(), blocks: [{ type: "paragraph", content: "legacy" }] };
  const revision = crypto.randomUUID();
  const a = load(item, revision);
  const b = load(item, revision);
  expect(a.doc.getMap("page").has("blocks")).toBe(true);
  prepareBody(a);
  expect(a.doc.getMap("page").has("blocks")).toBe(false);
  editPage(b, { ...readPage(b), title: "edited offline" });
  expect(mergePage(a, b)).toBe(true);
  expect(mergePage(b, a)).toBe(true);
  expect(readPage(a)).toStrictEqual(readPage(b));
  expect(readPage(a).title).toBe("edited offline");
  expect(a.doc.getMap("page").has("blocks")).toBe(false);
});
it("rejects corrupt v2 compressed states without altering the live document", () => {
  const [page] = forks();
  const before = snapshotPage(page);
  const badStates = [
    ["", "CRDT の形式が不正です"],
    [encode(new Uint8Array([0xff, 0xff])), "圧縮データの展開に失敗しました"],
    [encode(compressBytes(new Uint8Array([0xff, 0xfe, 0xfd]))), "Unexpected end of array"],
  ] as const;
  for (const [state, expectedError] of badStates) {
    expect(() => load({ ...before, crdt: { ...before.crdt, state } }, page.base)).toThrow(
      expectedError,
    );
  }
  expect(snapshotPage(page)).toStrictEqual(before);
});
it("clones a page document independently of the live instance", () => {
  const [page] = forks();
  const cloned = clonePage(page);
  documents.push(cloned);
  text(cloned).insert(0, "isolated ");
  expect(text(page).toString()).toBe("base");
  expect(text(cloned).toString()).toBe("isolated base");
});
it("converges three offline editors across all snapshot orders, duplicates and reopenings", () => {
  const [a, b] = forks();
  const c = load(snapshotPage(a), a.base);
  text(a).insert(0, "A");
  text(b).insert(4, "B");
  text(c).insert(2, "C");
  editPage(a, { ...readPage(a), title: "title A" });
  editPage(b, { ...readPage(b), title: "title B", favorite: true });
  editPage(c, { ...readPage(c), tags: ["offline"] });
  const states = [a, b, c].map(snapshotPage);
  const results = [];
  for (const order of [
    [0, 1, 2],
    [0, 2, 1],
    [1, 0, 2],
    [1, 2, 0],
    [2, 0, 1],
    [2, 1, 0],
  ]) {
    const target = load(states[order[0]], a.base);
    for (const index of [...order, ...order.toReversed()]) {
      expect(mergePage(target, load(states[index], a.base))).toBe(true);
    }
    const reopened = load(snapshotPage(target), a.base);
    expect(text(reopened).toString()).toBe("AbaCseB");
    results.push(readPage(reopened));
  }
  for (const result of results) {
    expect(result).toStrictEqual({ ...results[0], favorite: true, tags: ["offline"] });
  }
});

it("persists and merges callout and tableOfContents blocks across encrypted snapshots", async () => {
  const item = {
    ...createItem(),
    blocks: [
      { id: "toc-1", type: "tableOfContents", props: {} },
      {
        id: "callout-1",
        type: "callout",
        props: { variant: "warning" },
        content: [{ type: "text", text: "注意内容", styles: {} }],
      },
      { id: "h-1", type: "heading", props: { level: 2 }, content: "見出し" },
    ],
  };
  const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, [
    "encrypt",
    "decrypt",
  ]);
  const origin = load(item, crypto.randomUUID());
  prepareBody(origin);
  const encrypted = await encryptItem(key, crypto.randomUUID(), 1, origin.id, snapshotPage(origin));
  const reopened = load(await decryptItem(key, encrypted), encrypted.revisionId);

  const reopenedBlocks = readPage(reopened).blocks;
  expect(reopenedBlocks).toMatchObject([
    { id: "toc-1", type: "tableOfContents" },
    {
      id: "callout-1",
      type: "callout",
      props: { variant: "warning" },
      content: [{ type: "text", text: "注意内容", styles: {} }],
    },
    { id: "h-1", type: "heading", props: { level: 2 } },
  ]);

  const peer = load(snapshotPage(reopened), reopened.base);
  editPage(reopened, {
    ...readPage(reopened),
    blocks: [
      reopenedBlocks[0],
      {
        id: "callout-1",
        type: "callout",
        props: { variant: "danger" },
        content: [{ type: "text", text: "注意内容", styles: {} }],
      },
      reopenedBlocks[2],
    ],
  });
  editPage(peer, { ...readPage(peer), title: "同期テスト" });
  expect(mergePage(reopened, peer)).toBe(true);
  expect(mergePage(peer, reopened)).toBe(true);
  expect(readPage(reopened)).toStrictEqual(readPage(peer));
  expect(readPage(reopened).title).toBe("同期テスト");
  expect(readPage(reopened).blocks[1]).toMatchObject({
    type: "callout",
    props: { variant: "danger" },
  });
});

describe("rich-text snapshots", () => {
  it("should preserve styled text and nested list order after upgrading and reopening", async () => {
    const fragment = fc.string({
      unit: fc.constantFrom("a", " ", "e\u0301", "界", "🧪", "ס", "&"),
      minLength: 1,
      maxLength: 20,
    });
    const section = fc.record({
      bold: fragment,
      italic: fragment,
      entries: fc.array(fragment, { minLength: 1, maxLength: 3 }),
    });

    await fc.assert(
      fc.property(fc.array(section, { minLength: 1, maxLength: 3 }), (sections) => {
        const blocks = sections.map(({ bold, italic, entries }) => ({
          type: "paragraph",
          content: [
            { type: "text", text: bold, styles: { bold: true } },
            { type: "text", text: italic, styles: { italic: true } },
          ],
          children: entries.map((content) => ({ type: "bulletListItem", content })),
        }));
        const item = { ...createItem(), blocks };
        const page = load(item, item.id);

        prepareBody(page);
        const reopened = load(snapshotPage(page), item.id);

        expect(readPage(reopened).blocks).toMatchObject(
          blocks.map((block) => ({
            ...block,
            children: block.children.map(({ type, content }) => ({
              type,
              content: [{ type: "text", text: content, styles: {} }],
            })),
          })),
        );
      }),
      { seed: 19, numRuns: 40 },
    );
  });
});

it("merges simultaneous replies independently of body replacement and keeps deleted threads removed", () => {
  const [a, b] = forks();
  const author = crypto.randomUUID();
  applyComment(a.doc, { type: "post", text: "Review" }, author);
  mergePage(b, a);
  const threadId = readThreads(a.doc)[0].id;
  const reply = (page: PageDocument, value: string) =>
    applyComment(page.doc, { type: "post", threadId, text: value }, author);
  reply(a, "first");
  reply(b, "second");
  editPage(b, { ...readPage(b), blocks: [] });
  mergePage(a, b);
  mergePage(b, a);
  expect(readThreads(a.doc)).toStrictEqual(readThreads(b.doc));
  expect(
    readThreads(a.doc)[0]
      .messages.map((message) => message.text)
      .toSorted(),
  ).toStrictEqual(["Review", "first", "second"]);
  applyComment(a.doc, { type: "resolve", threadId, resolved: true }, author);
  expect(() => reply(a, "late")).toThrow("解決済み");
  applyComment(a.doc, { type: "delete", threadId }, author);
  reply(b, "offline");
  mergePage(a, b);
  mergePage(b, a);
  expect(readThreads(a.doc)).toStrictEqual([]);
  expect(readThreads(b.doc)).toStrictEqual([]);
  expect(() => reply(a, "stale")).toThrow("見つかりません");
});

it("keeps concurrent page threads distinct and skips invalid entries", () => {
  const [a, b] = forks();
  const author = crypto.randomUUID();
  applyComment(a.doc, { type: "post", text: "one" }, author);
  applyComment(b.doc, { type: "post", text: "two" }, author);
  b.doc.getMap("comments").set(crypto.randomUUID(), "invalid");
  mergePage(a, b);
  mergePage(b, a);
  expect(readThreads(a.doc)).toHaveLength(2);
  expect(readThreads(a.doc)).toStrictEqual(readThreads(b.doc));
});

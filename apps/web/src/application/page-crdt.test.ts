import {
  type PageDocument,
  editPage,
  loadPage,
  mergePage,
  pageDeleted,
  prepareBody,
  readPage,
  snapshotPage,
} from "./page-crdt.client";
import { requireValue } from "../../../../tests/fixtures/required";
import { afterEach, expect, it } from "vite-plus/test";
import * as Y from "yjs";
import { createItem } from "@veylo/core";
import { decode, encode, decryptItem, encryptItem } from "@veylo/crypto";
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
  return [load(snapshotPage(original), original.base), load(snapshotPage(original), original.base)];
}
it("converges concurrent character edits and independent page fields in either delivery order", () => {
  const [a, b] = forks();
  text(a).insert(0, "A");
  text(b).insert(4, "B");
  editPage(a, { ...readPage(a), title: "new title" });
  editPage(b, { ...readPage(b), favorite: true });
  mergePage(a, b);
  mergePage(b, a);
  expect(readPage(a)).toEqual(readPage(b));
  expect(readPage(a)).toMatchObject({ title: "new title", favorite: true });
  expect(text(a).toString()).toBe("AbaseB");
  mergePage(a, b);
  expect(text(a).toString()).toBe("AbaseB");
});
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
  expect(readPage(reopened)).toEqual(readPage(b));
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
  expect(readPage(a)).toEqual(readPage(b));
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
  expect(readPage(a)).toEqual(readPage(b));
  expect(text(a).toString()).toBe("replacement");
});
it("rejects unrelated pages, incompatible legacy bases, and tampered CRDT state", () => {
  const [a] = forks();
  const before = snapshotPage(a);
  expect(mergePage(a, load(createItem(), crypto.randomUUID()))).toBe(false);
  expect(mergePage(a, load(readPage(a), crypto.randomUUID()))).toBe(false);
  expect(snapshotPage(a)).toEqual(before);
  expect(() => load({ ...before, id: crypto.randomUUID() }, a.base)).toThrow("ID");
  expect(() => load({ ...before, title: "forged" }, a.base)).toThrow("一致");
  expect(() => load({ ...before, crdt: { ...before.crdt, v: 2 } }, a.base)).toThrow("形式");
});
it.each(["operations", "deletions"])(
  "rejects hidden pending CRDT %s in a full snapshot",
  (kind) => {
    const [page] = forks();
    const before = snapshotPage(page);
    const hidden = new Y.Doc();
    try {
      hidden.getText("hidden").insert(0, "seed");
      const vector = Y.encodeStateVector(hidden);
      if (kind === "operations") hidden.getText("hidden").insert(4, "later");
      else hidden.getText("hidden").delete(0, 4);
      const state = encode(
        Y.mergeUpdates([decode(before.crdt.state), Y.encodeStateAsUpdate(hidden, vector)]),
      );
      expect(() => load({ ...before, crdt: { ...before.crdt, state } }, page.base)).toThrow();
      expect(snapshotPage(page)).toEqual(before);
    } finally {
      hidden.destroy();
    }
  },
);
it.each([null, "AA", "AAAA", "A".repeat(1_000_001)])(
  "rejects malformed, truncated and oversized CRDT states without changing the open page",
  (state) => {
    const [page] = forks();
    const before = snapshotPage(page);
    expect(() =>
      load({ ...before, crdt: state === null ? null : { ...before.crdt, state } }, page.base),
    ).toThrow();
    expect(snapshotPage(page)).toEqual(before);
  },
);
it("rejects a merge exceeding the snapshot limit before changing the live document", () => {
  const [a, b] = forks();
  a.doc.getMap("extra").set("a", "a".repeat(400_000));
  b.doc.getMap("extra").set("b", "b".repeat(400_000));
  const before = snapshotPage(a);
  expect(() => mergePage(a, b)).toThrow();
  expect(snapshotPage(a)).toEqual(before);
});
it("rejects a merged body that cannot fit in the encrypted page limit", () => {
  const [a, b] = forks();
  text(a).insert(0, "あ".repeat(65_000));
  text(b).insert(4, "い".repeat(65_000));
  const before = snapshotPage(a);
  expect(() => mergePage(a, b)).toThrow("大きすぎ");
  expect(snapshotPage(a)).toEqual(before);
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
    for (const index of [...order, ...order.toReversed()])
      expect(mergePage(target, load(states[index], a.base))).toBe(true);
    const reopened = load(snapshotPage(target), a.base);
    expect(text(reopened).toString()).toBe("AbaCseB");
    results.push(readPage(reopened));
  }
  for (const result of results)
    expect(result).toEqual({ ...results[0], favorite: true, tags: ["offline"] });
});

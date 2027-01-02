import { afterEach, describe, expect, it } from "vite-plus/test";
import * as Y from "yjs";
import {
  applyTextSuggestion,
  loadPage,
  mergePage,
  prepareBody,
  readPage,
  readSuggestions,
  resolveSuggestions,
  snapshotPage,
  type PageDocument,
} from "@/application/pages/page-crdt.client";
import { pageMarkdown } from "@/application/pages/page-markdown";
import {
  encodeSuggestionMark,
  parseSuggestionMark,
  stripUnapprovedSuggestionsFromBlocks,
} from "@/application/pages/page-suggestions";
import { shareBlocks } from "@/application/pages/share-snapshot.client";
import { createItem } from "@veylo/core";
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

function createForks(contents: string[]) {
  const item = {
    ...createItem(),
    blocks: contents.map((content, index) => ({
      id: `p-${index}`,
      type: "paragraph",
      content,
    })),
  };
  const original = load(item, crypto.randomUUID());
  prepareBody(original);
  const snapshot = snapshotPage(original);
  return [load(snapshot, original.base), load(snapshot, original.base)] as const;
}

function firstXmlText(doc: Y.Doc): Y.XmlText {
  const find = (node: Y.XmlFragment | Y.XmlElement): Y.XmlText | undefined => {
    for (const child of node.toArray()) {
      if (child instanceof Y.XmlText) return child;
      if (child instanceof Y.XmlElement) {
        const found = find(child);
        if (found) return found;
      }
    }
    return undefined;
  };
  return requireValue(find(doc.getXmlFragment("body")));
}

function xmlTextPlainContent(node: Y.XmlText): string {
  const delta: unknown = node.toDelta();
  if (!Array.isArray(delta)) return "";
  return delta
    .map((part) => (isRecord(part) && typeof part.insert === "string" ? part.insert : ""))
    .join("");
}

function listBodyTexts(doc: Y.Doc): string[] {
  const texts: string[] = [];
  const walk = (node: Y.XmlFragment | Y.XmlElement) => {
    const children: unknown[] = node.toArray();
    for (const child of children) {
      if (child instanceof Y.XmlText) {
        texts.push(xmlTextPlainContent(child));
      } else if (child instanceof Y.XmlElement) {
        walk(child);
      }
    }
  };
  walk(doc.getXmlFragment("body"));
  return texts;
}

function hasSuggestionStyle(blocks: unknown[]): boolean {
  const serialized = JSON.stringify(blocks);
  return serialized.includes('"suggestion"');
}

describe("suggestion mark codec", () => {
  it("encodes and parses valid marks and rejects malformed values", () => {
    const id = crypto.randomUUID();
    const author = crypto.randomUUID();
    const encoded = encodeSuggestionMark({ kind: "insert", id, author, createdAt: 1_700_000_000 });
    expect(encoded).toBe(`insert:${id}:${author}:1700000000`);
    expect(parseSuggestionMark(encoded)).toStrictEqual({
      kind: "insert",
      id,
      author,
      createdAt: 1_700_000_000,
    });
    expect(parseSuggestionMark(null)).toBeUndefined();
    expect(parseSuggestionMark(`replace:${id}:${author}:1`)).toBeUndefined();
    expect(parseSuggestionMark(`insert:not-a-uuid:${author}:1`)).toBeUndefined();
    expect(parseSuggestionMark(`delete:${id}:bad:1`)).toBeUndefined();
    expect(parseSuggestionMark(`insert:${id}:${author}:01`)).toBeUndefined();
    expect(parseSuggestionMark(`insert:${id}:${author}:-1`)).toBeUndefined();
    expect(parseSuggestionMark(`insert:${id}:${author}:1e3`)).toBeUndefined();
    expect(parseSuggestionMark(`insert:${id}:${author}:99999999999999999999`)).toBeUndefined();
    expect(parseSuggestionMark(`insert:${id}:${author}:1:extra`)).toBeUndefined();
    expect(() =>
      encodeSuggestionMark({ kind: "delete", id: "invalid", author, createdAt: 1 }),
    ).toThrow("変更提案の形式が不正です");
    expect(() => encodeSuggestionMark({ kind: "insert", id, author, createdAt: -5 })).toThrow(
      "変更提案の形式が不正です",
    );
  });
});

describe("Yjs suggestion CRDT lifecycle", () => {
  it("applies insert, delete, and replacement suggestions and round-trips through snapshots", () => {
    const [page] = createForks(["Hello world"]);
    const author = crypto.randomUUID();
    const insertId = applyTextSuggestion(page.doc, {
      offset: 11,
      insertText: "!",
      author,
      createdAt: 100,
    });
    const deleteId = applyTextSuggestion(page.doc, {
      offset: 0,
      deleteCount: 5,
      author,
      createdAt: 200,
    });
    const replaceId = applyTextSuggestion(page.doc, {
      offset: 6,
      deleteCount: 5,
      insertText: "Veylo",
      author,
      createdAt: 300,
    });

    const expected = [
      { id: deleteId, author, createdAt: 200, insertedText: "", deletedText: "Hello" },
      { id: replaceId, author, createdAt: 300, insertedText: "Veylo", deletedText: "world" },
      { id: insertId, author, createdAt: 100, insertedText: "!", deletedText: "" },
    ];
    expect(readSuggestions(page.doc)).toStrictEqual(expected);

    const reopened = load(snapshotPage(page), page.base);
    expect(readSuggestions(reopened.doc)).toStrictEqual(expected);
    expect(hasSuggestionStyle(readPage(reopened).blocks)).toBe(true);
  });

  it("validates suggestion target block and range before mutating", () => {
    const [page] = createForks(["abc"]);
    const author = crypto.randomUUID();
    expect(() =>
      applyTextSuggestion(page.doc, { blockIndex: 9, offset: 0, insertText: "x", author }),
    ).toThrow("対象のブロックが見つかりません");
    expect(() =>
      applyTextSuggestion(page.doc, { offset: 0, deleteCount: 0, insertText: "", author }),
    ).toThrow("変更提案の範囲が不正です");
    expect(() => applyTextSuggestion(page.doc, { offset: 2, deleteCount: 5, author })).toThrow(
      "変更提案の範囲が不正です",
    );
    expect(() => applyTextSuggestion(page.doc, { offset: -1, insertText: "x", author })).toThrow(
      "変更提案の範囲が不正です",
    );
    expect(readSuggestions(page.doc)).toStrictEqual([]);
  });

  it("converges offline concurrent suggestions on the same paragraph and across blocks", () => {
    const [peerA, peerB] = createForks(["alpha beta", "second block"]);
    const authorA = crypto.randomUUID();
    const authorB = crypto.randomUUID();

    applyTextSuggestion(peerA.doc, {
      blockIndex: 0,
      offset: 0,
      deleteCount: 5,
      insertText: "ALPHA",
      author: authorA,
      createdAt: 10,
    });
    applyTextSuggestion(peerB.doc, {
      blockIndex: 0,
      offset: 6,
      insertText: "gamma ",
      author: authorB,
      createdAt: 20,
    });
    applyTextSuggestion(peerB.doc, {
      blockIndex: 1,
      offset: 7,
      deleteCount: 5,
      insertText: "line",
      author: authorB,
      createdAt: 30,
    });

    expect(mergePage(peerA, peerB)).toBe(true);
    expect(mergePage(peerB, peerA)).toBe(true);
    expect(readSuggestions(peerA.doc)).toStrictEqual(readSuggestions(peerB.doc));
    expect(readSuggestions(peerA.doc)).toHaveLength(3);
    expect(readPage(peerA)).toStrictEqual(readPage(peerB));
  });

  it("resolves individual accept/reject and batch accept/reject cleanly", () => {
    const [basePage] = createForks(["one two three"]);
    const author = crypto.randomUUID();
    const replaceId = applyTextSuggestion(basePage.doc, {
      offset: 4,
      deleteCount: 3,
      insertText: "TWO",
      author,
      createdAt: 1,
    });
    const insertId = applyTextSuggestion(basePage.doc, {
      offset: 16,
      insertText: " four",
      author,
      createdAt: 2,
    });
    const shared = snapshotPage(basePage);

    const individual = load(shared, basePage.base);
    expect(
      resolveSuggestions(individual.doc, { decision: "accept", suggestionId: replaceId }),
    ).toBe(1);
    expect(listBodyTexts(individual.doc)).toStrictEqual(["one TWO three four"]);
    expect(resolveSuggestions(individual.doc, { decision: "reject", suggestionId: insertId })).toBe(
      1,
    );
    expect(listBodyTexts(individual.doc)).toStrictEqual(["one TWO three"]);
    expect(readSuggestions(individual.doc)).toStrictEqual([]);
    expect(hasSuggestionStyle(readPage(individual).blocks)).toBe(false);
    expect(() =>
      resolveSuggestions(individual.doc, { decision: "accept", suggestionId: crypto.randomUUID() }),
    ).toThrow("変更提案が見つかりません");

    const acceptAll = load(shared, basePage.base);
    expect(resolveSuggestions(acceptAll.doc, { decision: "accept" })).toBe(2);
    expect(listBodyTexts(acceptAll.doc)).toStrictEqual(["one TWO three four"]);
    expect(readSuggestions(acceptAll.doc)).toStrictEqual([]);
    expect(hasSuggestionStyle(readPage(acceptAll).blocks)).toBe(false);

    const rejectAll = load(shared, basePage.base);
    expect(resolveSuggestions(rejectAll.doc, { decision: "reject" })).toBe(2);
    expect(listBodyTexts(rejectAll.doc)).toStrictEqual(["one two three"]);
    expect(readSuggestions(rejectAll.doc)).toStrictEqual([]);
    expect(hasSuggestionStyle(readPage(rejectAll).blocks)).toBe(false);

    expect(resolveSuggestions(rejectAll.doc, { decision: "accept" })).toBe(0);
  });

  it("ignores malformed suggestion marks stored in Y.XmlText", () => {
    const [page] = createForks(["seed"]);
    firstXmlText(page.doc).insert(4, " bad", { suggestion: { stringValue: "invalid:mark" } });
    expect(readSuggestions(page.doc)).toStrictEqual([]);
    expect(resolveSuggestions(page.doc, { decision: "reject" })).toBe(0);
  });
});

describe("committed-only block views", () => {
  it("strips unapproved insertions and author UUIDs across nested blocks, links, and tables", () => {
    const author = crypto.randomUUID();
    const insertMark = encodeSuggestionMark({
      kind: "insert",
      id: crypto.randomUUID(),
      author,
      createdAt: 100,
    });
    const deleteMark = encodeSuggestionMark({
      kind: "delete",
      id: crypto.randomUUID(),
      author,
      createdAt: 200,
    });
    const blocks = [
      {
        id: "p-1",
        type: "paragraph",
        content: [
          { type: "text", text: "Keep ", styles: {} },
          { type: "text", text: "Draft", styles: { suggestion: insertMark } },
          { type: "text", text: "Original", styles: { bold: true, suggestion: deleteMark } },
          { type: "text", text: "Corrupt", styles: { suggestion: "bad-mark" } },
          {
            type: "link",
            href: "https://example.com",
            content: [
              { type: "text", text: "LinkBase", styles: {} },
              { type: "text", text: "LinkDraft", styles: { suggestion: insertMark } },
            ],
          },
        ],
        children: [
          {
            id: "c-1",
            type: "bulletListItem",
            content: [
              { type: "text", text: "Child", styles: { suggestion: deleteMark } },
              { type: "text", text: "HiddenChild", styles: { suggestion: insertMark } },
            ],
          },
        ],
      },
      {
        id: "t-1",
        type: "table",
        content: {
          type: "tableContent",
          rows: [
            {
              cells: [
                [
                  { type: "text", text: "CellKeep", styles: { suggestion: deleteMark } },
                  { type: "text", text: "CellDrop", styles: { suggestion: insertMark } },
                ],
                {
                  content: [
                    { type: "text", text: "ObjKeep", styles: {} },
                    { type: "text", text: "ObjDrop", styles: { suggestion: insertMark } },
                  ],
                },
              ],
            },
          ],
        },
      },
    ];

    const stripped = stripUnapprovedSuggestionsFromBlocks(blocks);
    const strippedJson = JSON.stringify(stripped);
    expect(strippedJson).not.toContain(author);
    expect(strippedJson).not.toContain('"suggestion"');
    expect(strippedJson).not.toContain("Draft");
    expect(strippedJson).not.toContain("LinkDraft");
    expect(strippedJson).not.toContain("HiddenChild");
    expect(strippedJson).not.toContain("CellDrop");
    expect(strippedJson).not.toContain("ObjDrop");
    expect(strippedJson).toContain("Original");
    expect(strippedJson).toContain("Corrupt");
    expect(strippedJson).toContain("Child");
    expect(strippedJson).toContain("CellKeep");
    expect(strippedJson).toContain("ObjKeep");

    const shared = shareBlocks(blocks, (ref) => ref);
    const sharedJson = JSON.stringify(shared);
    expect(sharedJson).not.toContain(author);
    expect(sharedJson).not.toContain("Draft");
    expect(sharedJson).toContain("Original");

    const exported = pageMarkdown({ ...createItem(), title: "Title", blocks }, crypto.randomUUID());
    expect(exported.markdown).not.toContain(author);
    expect(exported.markdown).not.toContain("Draft");
    expect(exported.markdown).not.toContain("HiddenChild");
    expect(exported.markdown).not.toContain("CellDrop");
    expect(exported.markdown).toContain("Original");
    expect(exported.markdown).toContain("Child");
    expect(exported.markdown).toContain("CellKeep");
  });
});

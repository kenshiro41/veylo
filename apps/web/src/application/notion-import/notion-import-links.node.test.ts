import { expect, it } from "vite-plus/test";
import { createItem } from "@veylo/core";
import { importContentRewriter, importLinkResolver, sourceId } from "./notion-import-links.client";

const uuid = "abcdef01-2345-6789-abcd-ef0123456789";
const id = "abcdef0123456789abcdef0123456789";

function fixture(...paths: string[]) {
  const page = createItem();
  const warnings = new Set<string>();
  const links = importLinkResolver("folder/source.md", crypto.randomUUID(), {
    files: new Map(["café.md", ...paths].map((path) => [path, new Uint8Array([1])])),
    pages: new Map([["café.md", page]]),
    ids: new Map([[id, page.id]]),
    wiki: new Map(),
    attachments: new Map(),
    warnings,
  });
  return { resolve: links.resolve, rewrite: importContentRewriter(links), warnings, page };
}

it.for([id, uuid, "Title " + id.toUpperCase() + ".md", uuid.toUpperCase() + ".html"])(
  "canonicalizes the trailing Notion ID in %s",
  (path) => {
    expect(sourceId(path)).toBe(id);
  },
);

it.for([id.slice(1), uuid + "/other.md", id + ".md.zip"])(
  "rejects incomplete or non-terminal IDs in %s",
  (path) => {
    expect(sourceId(path)).toBeUndefined();
  },
);

it("resolves decoded NFC paths and literal malformed escapes but cannot traverse above the archive", () => {
  const { resolve, warnings, page } = fixture("folder/100%.png");
  expect(resolve("../cafe%CC%81.md?q=1#section", false)).toStrictEqual({ url: "#page=" + page.id });
  expect(resolve("./100%.png", true)).toMatchObject({ name: "100%.png" });
  expect(resolve("../%2e%2e/café.md", false)).toBeUndefined();
  expect([...warnings]).toStrictEqual(["参照先が見つかりません: ../%2e%2e/café.md"]);
});

it.for(["javascript:alert(1)", "data:text/html,x", "/root", "//host/path", "\\host", "http://["])(
  "removes unsafe link %s with a warning",
  (url) => {
    const { resolve, warnings } = fixture();
    expect(resolve(url, false)).toBeUndefined();
    expect([...warnings]).toStrictEqual(["安全でないリンクを除去しました。"]);
  },
);

it.for(["mailto:user@example.com", "tel:123"])("allows %s only as a link", (url) => {
  const { resolve, warnings } = fixture();
  expect(resolve(url, false)).toStrictEqual({ url });
  expect(warnings.size).toBe(0);
  expect(resolve(url, true)).toBeUndefined();
  expect([...warnings]).toStrictEqual(["安全でないリンクを除去しました。"]);
});

it.for(["notion.so", "team.notion.site", "www.notion.com"])("maps imported pages on %s", (host) => {
  const { resolve, page } = fixture();
  expect(resolve("https://" + host + "/title-" + id + "?x", false)).toStrictEqual({
    url: "#page=" + page.id,
  });
});

it("retains external media as a link even with a misleading Notion suffix", () => {
  const { rewrite, warnings } = fixture();
  const url = "https://othernotion.so/" + id;
  expect(rewrite({ type: "image", props: { url, name: "photo" } })).toStrictEqual({
    type: "paragraph",
    content: [{ type: "link", href: url, content: [{ type: "text", text: "photo", styles: {} }] }],
  });
  expect([...warnings]).toStrictEqual([
    "外部の画像・動画は自動取得せず、リンクとして取り込みました。",
  ]);
});

it.for([
  ["image", "a.SVG", "file"],
  ["video", "a.html", "file"],
  ["image", "a.htm", "file"],
  ["image", "a.png", "image"],
  ["video", "a.mp4", "video"],
])("imports %s %s as %s using the resolved filename", ([type, url, expected]) => {
  const { rewrite, resolve } = fixture("folder/" + url);
  const link = resolve(url, false);
  expect(link?.url).toMatch(/^#file=.+/);
  expect(rewrite({ type, props: { url, name: "safe.png" } })).toStrictEqual({
    type: expected,
    props: { name: url, url: link?.url.replace("#file=", "veylo-file:") },
  });
});

it("replaces unresolved media with plain text", () => {
  const { rewrite } = fixture();
  expect(rewrite({ type: "video", props: { url: "missing" } })).toStrictEqual({
    type: "paragraph",
    content: [{ type: "text", text: "参照先が見つからない添付ファイル", styles: {} }],
  });
});

const text = (value: string) => ({ type: "text", text: value, styles: {} });

it("flattens wiki text, stripped links and unresolved mentions while remapping known mentions", () => {
  const { rewrite, page } = fixture();
  expect(
    rewrite([
      text("see [[café|here]]"),
      { type: "link", href: "javascript:x", content: [text("label")] },
      { type: "pageMention", props: { pageId: crypto.randomUUID(), fallbackTitle: "missing" } },
      { type: "pageMention", props: { pageId: uuid, fallbackTitle: " " } },
    ]),
  ).toStrictEqual([
    text("see "),
    { type: "link", href: "#page=" + page.id, content: [text("here")] },
    text("label"),
    text("missing"),
    { type: "pageMention", props: { pageId: page.id, fallbackTitle: "ページ" } },
  ]);
});

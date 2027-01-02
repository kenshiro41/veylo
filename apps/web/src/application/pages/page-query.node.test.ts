import { expect, it } from "vite-plus/test";
import { createItem } from "@veylo/core";
import { formatPageQuery, pageFilterPredicate, parsePageQuery } from "./page-query";

function matchesQuery(
  query: string,
  item: ReturnType<typeof createItem>,
  uncached = new Set<string>(),
) {
  const { filters } = parsePageQuery(query);
  return pageFilterPredicate(filters, uncached)(item);
}

it("keeps unknown or invalid tokens literal and combines exact tags with state filters", () => {
  const { search, filters } = parsePageQuery(
    'annual TAG:"Team Work" report tag:dev is:favorite is:locked from:2025-02-29 is:draft',
  );
  expect(search).toBe("annual report from:2025-02-29 is:draft");
  const matches = pageFilterPredicate(filters, new Set());
  const item = { ...createItem(), tags: ["team work", "Dev"], locked: true, favorite: true };
  expect(matches(item)).toBe(true);
  expect(matches({ ...item, tags: ["team work", "developer"] })).toBe(false);
  expect(matches({ ...item, tags: ["dev"] })).toBe(false);
  expect(matches({ ...item, locked: false })).toBe(false);
  expect(matches({ ...item, favorite: false })).toBe(false);
});

it("includes both local calendar days and requires a known saved revision", () => {
  const { filters } = parsePageQuery("from:2024-02-29 to:2024-03-01");
  const item = createItem();
  const matches = (time: number) => pageFilterPredicate(filters, new Set(), () => time)(item);
  const start = new Date(2024, 1, 29).getTime();
  const end = new Date(2024, 2, 2).getTime();
  expect(matches(start - 1)).toBe(false);
  expect(matches(start)).toBe(true);
  expect(matches(end - 1)).toBe(true);
  expect(matches(end)).toBe(false);
  expect(pageFilterPredicate(filters, new Set())(item)).toBe(false);
});

it("distinguishes local attachments from external links and unknown bodies", () => {
  const item = createItem();
  const attached = { ...item, blocks: [{ children: [{ href: "#file=" + crypto.randomUUID() }] }] };
  const external = { ...item, blocks: [{ props: { url: "https://example.org/image.png" } }] };
  for (const query of ["has:attachment", "no:attachment"]) {
    const { filters } = parsePageQuery(query);
    const matches = pageFilterPredicate(filters, new Set());
    expect(matches(attached)).toBe(query === "has:attachment");
    expect(matches(external)).toBe(query === "no:attachment");
    expect(pageFilterPredicate(filters, new Set([item.id]))(item)).toBe(false);
  }
});

it.for([{ word: "画像" }, { word: "image" }])(
  "keeps literal body term '$word' as search text rather than an image filter",
  ({ word }) => {
    expect(parsePageQuery(word)).toStrictEqual({ search: word, filters: [] });
    const item = { ...createItem(), blocks: [{ type: "paragraph", content: word }] };
    expect(pageFilterPredicate([], new Set())(item)).toBe(true);
  },
);

it.for([
  {
    label: "has:image matches an image with a URL",
    query: "has:image",
    blocks: [{ type: "image", props: { url: "veylo-file:image", alt: "構成図" } }],
    expected: true,
  },
  {
    label: "has:image ignores a placeholder image without a URL",
    query: "has:image",
    blocks: [{ type: "image", props: { alt: "構成図" } }],
    expected: false,
  },
  {
    label: "has:image finds an image nested under children",
    query: "has:image",
    blocks: [
      {
        type: "paragraph",
        children: [{ type: "image", props: { url: "veylo-file:nested", alt: "nested" } }],
      },
    ],
    expected: true,
  },
  {
    label: "no:image matches a page with only literal body text",
    query: "no:image",
    blocks: [{ type: "paragraph", content: "画像 image" }],
    expected: true,
  },
])("$label", ({ query, blocks, expected }) => {
  const item = { ...createItem(), blocks };
  expect(matchesQuery(query, item)).toBe(expected);
});

it.for([
  { query: "has:image:構成", expected: true },
  { query: "has:image:diagram", expected: true },
  { query: 'has:image:"Architecture Overview"', expected: true },
  { query: "has:image:ARCHITECTURE", expected: true },
  { query: 'has:image:"構成 \\"図\\""', expected: true },
  { query: "has:image:secret-name", expected: false },
  { query: "has:image:missing", expected: false },
  { query: "no:image:構成", expected: false },
  { query: "no:image:secret-name", expected: true },
  { query: "no:image:missing", expected: true },
])("evaluates image argument filter '$query'", ({ query, expected }) => {
  const item = {
    ...createItem(),
    blocks: [
      {
        type: "image",
        props: {
          url: "veylo-file:image",
          name: "secret-name",
          alt: '構成 "図" Diagram',
          caption: "Architecture Overview",
        },
      },
    ],
  };
  expect(matchesQuery(query, item)).toBe(expected);
});

it("does not match image alt filters against images without alt or caption", () => {
  const item = {
    ...createItem(),
    blocks: [{ type: "image", props: { url: "veylo-file:image" } }],
  };
  expect(matchesQuery("has:image", item)).toBe(true);
  expect(matchesQuery("has:image:something", item)).toBe(false);
  expect(matchesQuery("no:image:something", item)).toBe(true);
});

it.for([
  {
    query: "has:code",
    blocks: [{ type: "codeBlock", props: { language: "ts" } }],
    expected: true,
  },
  {
    query: "no:code",
    blocks: [{ type: "codeBlock", props: { language: "ts" } }],
    expected: false,
  },
  {
    query: "has:code",
    blocks: [{ type: "paragraph", content: "code" }],
    expected: false,
  },
  {
    query: "no:code",
    blocks: [{ type: "paragraph", content: "code" }],
    expected: true,
  },
  {
    query: "has:code:ts",
    blocks: [{ type: "codeBlock", props: { language: "typescript" } }],
    expected: true,
  },
  {
    query: "has:code:typescript",
    blocks: [{ type: "codeBlock", props: { language: "ts" } }],
    expected: true,
  },
  {
    query: "has:code:py",
    blocks: [{ type: "codeBlock", props: { language: "python" } }],
    expected: true,
  },
  {
    query: "has:code:python",
    blocks: [{ type: "codeBlock", props: { language: "py" } }],
    expected: true,
  },
  {
    query: "has:code:TS",
    blocks: [{ type: "codeBlock", props: { language: "TypeScript" } }],
    expected: true,
  },
  {
    query: "no:code:ts",
    blocks: [{ type: "codeBlock", props: { language: "typescript" } }],
    expected: false,
  },
  {
    query: "no:code:ts",
    blocks: [{ type: "codeBlock", props: { language: "py" } }],
    expected: true,
  },
  {
    query: "has:code:text",
    blocks: [{ type: "codeBlock" }],
    expected: true,
  },
  {
    query: "has:code:text",
    blocks: [{ type: "codeBlock", props: { language: "  " } }],
    expected: true,
  },
  {
    query: "has:code:plain",
    blocks: [{ type: "codeBlock", props: { language: "txt" } }],
    expected: true,
  },
  {
    query: "has:code:text",
    blocks: [{ type: "codeBlock", props: { language: "brainfuck" } }],
    expected: false,
  },
  {
    query: "has:code:brainfuck",
    blocks: [{ type: "codeBlock", props: { language: "BrainFuck" } }],
    expected: true,
  },
])("evaluates '$query' for code blocks", ({ query, blocks, expected }) => {
  const item = { ...createItem(), blocks };
  expect(matchesQuery(query, item)).toBe(expected);
});

it.for([
  { label: "table blocks", value: "table", blocks: [{ type: "table" }] },
  { label: "checklist items", value: "checklist", blocks: [{ type: "checkListItem" }] },
  { label: "math blocks", value: "math", blocks: [{ type: "math", props: { latex: "x" } }] },
  {
    label: "inline math in paragraphs",
    value: "math",
    blocks: [{ type: "paragraph", content: [{ type: "inlineMath", props: { latex: "y" } }] }],
  },
  {
    label: "inline math in table cells",
    value: "math",
    blocks: [
      {
        type: "table",
        content: {
          type: "tableContent",
          rows: [{ cells: [[{ type: "inlineMath", props: { latex: "z" } }]] }],
        },
      },
    ],
  },
  {
    label: "file blocks with a URL",
    value: "file",
    blocks: [{ type: "file", props: { url: "veylo-file:file", name: "a.pdf" } }],
  },
  { label: "callout blocks", value: "callout", blocks: [{ type: "callout" }] },
])("detects $label with has:$value and no:$value", ({ value, blocks }) => {
  const item = { ...createItem(), blocks };
  expect(matchesQuery(`has:${value}`, item)).toBe(true);
  expect(matchesQuery(`no:${value}`, item)).toBe(false);
  const plain = { ...createItem(), blocks: [{ type: "paragraph", content: "text" }] };
  expect(matchesQuery(`has:${value}`, plain)).toBe(false);
  expect(matchesQuery(`no:${value}`, plain)).toBe(true);
});

it("ignores file blocks without a URL", () => {
  const item = { ...createItem(), blocks: [{ type: "file", props: { name: "a.pdf" } }] };
  expect(matchesQuery("has:file", item)).toBe(false);
  expect(matchesQuery("no:file", item)).toBe(true);
});

it.for([
  { query: "has:attachment" },
  { query: "no:attachment" },
  { query: "has:image" },
  { query: "no:image" },
  { query: "has:image:構成" },
  { query: "no:image:構成" },
  { query: "has:code" },
  { query: "no:code" },
  { query: "has:code:ts" },
  { query: "no:code:ts" },
  { query: "has:table" },
  { query: "no:table" },
  { query: "has:checklist" },
  { query: "no:checklist" },
  { query: "has:math" },
  { query: "no:math" },
  { query: "has:file" },
  { query: "no:file" },
  { query: "has:callout" },
  { query: "no:callout" },
])("returns false for uncached pages with '$query'", ({ query }) => {
  const item = {
    ...createItem(),
    blocks: [
      { type: "paragraph", children: [{ href: "#file=" + crypto.randomUUID() }] },
      { type: "image", props: { url: "veylo-file:image", alt: "構成" } },
      { type: "codeBlock", props: { language: "ts" } },
      { type: "table" },
      { type: "checkListItem" },
      { type: "math" },
      { type: "file", props: { url: "veylo-file:file" } },
      { type: "callout" },
    ],
  };
  expect(matchesQuery(query, item, new Set([item.id]))).toBe(false);
});

it.for([{ token: "has:unknown" }, { token: "has:image:" }, { token: "has:code:" }])(
  "keeps invalid block filter '$token' literal in search",
  ({ token }) => {
    expect(parsePageQuery(token)).toStrictEqual({ search: token, filters: [] });
    expect(parsePageQuery(`${token} has:table`)).toStrictEqual({
      search: token,
      filters: [{ key: "has", value: "table" }],
    });
  },
);

it("serializes search and filters and round-trips quoted tag and block arguments", () => {
  const search = "quarterly report";
  const filters = [
    { key: "tag", value: "Team Work" },
    { key: "tag", value: 'say "hi" \\ ok' },
    { key: "is", value: "favorite" },
    { key: "has", value: "image", arg: "構成 図" },
    { key: "no", value: "image", arg: 'say "hi" \\ ok' },
    { key: "has", value: "code", arg: "ts" },
    { key: "has", value: "table" },
  ];
  const formatted = formatPageQuery(search, filters);
  expect(formatted).toBe(
    'quarterly report tag:"Team Work" tag:"say \\"hi\\" \\\\ ok" is:favorite has:image:"構成 図" no:image:"say \\"hi\\" \\\\ ok" has:code:ts has:table',
  );
  expect(parsePageQuery(formatted)).toStrictEqual({ search, filters });
});

it("formats parsed queries into canonical form", () => {
  const parsed = parsePageQuery('alpha tag:"Team Work" has:image:"構成 図" no:code:ts is:favorite');
  expect(parsed).toStrictEqual({
    search: "alpha",
    filters: [
      { key: "tag", value: "Team Work" },
      { key: "has", value: "image", arg: "構成 図" },
      { key: "no", value: "code", arg: "ts" },
      { key: "is", value: "favorite" },
    ],
  });
  expect(formatPageQuery(parsed.search, parsed.filters)).toBe(
    'alpha tag:"Team Work" has:image:"構成 図" no:code:ts is:favorite',
  );
});

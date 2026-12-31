import { describe, expect, it } from "vite-plus/test";
import {
  canTriggerMentionAtSelection,
  DEFAULT_PAGE_ICON,
  derivePageBacklinks,
  extractOutgoingPageIds,
  MISSING_PAGE_MENTION_LABEL,
  PageBacklinkIndex,
  PAGE_MENTION_TYPE,
  parseInternalPageTarget,
  resolvePageMentionDisplay,
  UNTITLED_PAGE_LABEL,
} from "@/application/pages/page-links-model";
import {
  buildPageMentionCandidates,
  groupMentionCandidates,
  MAX_MENTION_RESULTS,
} from "@/ui/editor/editor-mention-candidates";
import { createItem, type Item } from "@veylo/core";

function makePage(overrides: Partial<Item> & Pick<Item, "id" | "title">): Item {
  return {
    ...createItem(overrides.parentId ?? null),
    ...overrides,
  };
}

describe("resolvePageMentionDisplay", () => {
  it("resolves live title, icon, and #page= href from authorized items", () => {
    const pageId = crypto.randomUUID();
    const target = makePage({ id: pageId, title: "設計ガイド", icon: "📚" });
    const resolved = resolvePageMentionDisplay({ pageId, fallbackTitle: "旧タイトル" }, [target]);
    expect(resolved).toStrictEqual({
      pageId,
      validId: true,
      found: true,
      title: "設計ガイド",
      icon: "📚",
      href: `#page=${pageId}`,
    });
  });

  it("normalizes empty live titles to untitled label and missing icons to default icon", () => {
    const pageId = crypto.randomUUID();
    const target = makePage({ id: pageId, title: "   ", icon: "" });
    const resolved = resolvePageMentionDisplay({ pageId, fallbackTitle: "旧名" }, [target]);
    expect(resolved.found).toBe(true);
    expect(resolved.title).toBe(UNTITLED_PAGE_LABEL);
    expect(resolved.icon).toBe(DEFAULT_PAGE_ICON);
  });

  it("falls back safely when target page is deleted, unauthorized, or has an invalid ID", () => {
    const missingId = crypto.randomUUID();
    const missingWithFallback = resolvePageMentionDisplay(
      { pageId: missingId, fallbackTitle: "削除前の名前" },
      [],
    );
    expect(missingWithFallback).toStrictEqual({
      pageId: missingId,
      validId: true,
      found: false,
      title: "削除前の名前",
      icon: DEFAULT_PAGE_ICON,
      href: `#page=${missingId}`,
    });

    const missingNoFallback = resolvePageMentionDisplay(
      { pageId: missingId, fallbackTitle: "  " },
      [],
    );
    expect(missingNoFallback.title).toBe(MISSING_PAGE_MENTION_LABEL);
    expect(missingNoFallback.href).toBe(`#page=${missingId}`);

    const malformed = resolvePageMentionDisplay(
      { pageId: "javascript:alert(1)", fallbackTitle: "" },
      [],
    );
    expect(malformed.validId).toBe(false);
    expect(malformed.found).toBe(false);
    expect(malformed.href).toBeNull();
    expect(malformed.title).toBe(MISSING_PAGE_MENTION_LABEL);
  });
});

describe("parseInternalPageTarget and extractOutgoingPageIds", () => {
  const wsA = crypto.randomUUID();
  const wsB = crypto.randomUUID();
  const pageA = crypto.randomUUID();
  const pageB = crypto.randomUUID();
  const pageC = crypto.randomUUID();

  it.for([
    {
      label: "direct #page=<uuid>",
      href: `#page=${pageA.toUpperCase()}`,
      expected: pageA.toLowerCase(),
    },
    {
      label: "same-workspace relative route",
      href: `/${wsA}/pages/${pageB}`,
      expected: pageB.toLowerCase(),
    },
    {
      label: "same-origin absolute route in current workspace",
      href: `https://veylo.example/${wsA}/pages/${pageC}`,
      expected: pageC.toLowerCase(),
    },
    {
      label: "same-origin hash link on current route",
      href: `https://veylo.example/${wsA}/pages/${pageB}#page=${pageA}`,
      expected: pageA.toLowerCase(),
    },
    {
      label: "different workspace route is excluded",
      href: `/${wsB}/pages/${pageB}`,
      expected: null,
    },
    {
      label: "external origin route is excluded",
      href: `https://evil.example/${wsA}/pages/${pageB}`,
      expected: null,
    },
    {
      label: "attachment hash link #file= is excluded",
      href: `#file=${pageA}`,
      expected: null,
    },
    {
      label: "unsafe javascript scheme is excluded",
      href: "javascript:alert(1)",
      expected: null,
    },
  ])("parses $label", ({ href, expected }) => {
    expect(
      parseInternalPageTarget(href, {
        currentWorkspaceId: wsA,
        baseUrl: `https://veylo.example/${wsA}/pages/${pageB}`,
      }),
    ).toBe(expected);
  });

  it("extracts unique outgoing page IDs across mentions, links, nested lists, callouts, and table cells", () => {
    const blocks = [
      {
        type: "paragraph",
        content: [
          { type: PAGE_MENTION_TYPE, props: { pageId: pageA, fallbackTitle: "A" } },
          {
            type: "link",
            href: `#page=${pageA}`,
            content: [{ type: "text", text: "重複A", styles: {} }],
          },
          {
            type: "link",
            href: `/${wsB}/pages/${pageC}`,
            content: [{ type: "text", text: "別WS", styles: {} }],
          },
        ],
        children: [
          {
            type: "callout",
            props: { variant: "info" },
            content: [{ type: PAGE_MENTION_TYPE, props: { pageId: pageB, fallbackTitle: "B" } }],
          },
        ],
      },
      {
        type: "table",
        content: {
          type: "tableContent",
          rows: [
            {
              cells: [
                [
                  {
                    type: "link",
                    href: `/${wsA}/pages/${pageC}`,
                    content: [{ type: "text", text: "表内C", styles: {} }],
                  },
                ],
              ],
            },
          ],
        },
      },
    ];

    const outgoing = extractOutgoingPageIds(blocks, {
      currentWorkspaceId: wsA,
      baseUrl: `https://veylo.example/${wsA}/pages/${pageA}`,
    });
    expect([...outgoing].toSorted()).toStrictEqual(
      [pageA.toLowerCase(), pageB.toLowerCase(), pageC.toLowerCase()].toSorted(),
    );
  });
});

describe("derivePageBacklinks and PageBacklinkIndex", () => {
  it("derives deduplicated backlinks in tree order, skips self-references and uncached bodies, and clears cache on prune/clear", () => {
    const wsId = crypto.randomUUID();
    const target = makePage({ id: crypto.randomUUID(), title: "ターゲット", order: 0 });
    const root = makePage({
      id: crypto.randomUUID(),
      title: "親ドキュメント",
      icon: "📚",
      order: 1,
    });
    const child = makePage({
      id: crypto.randomUUID(),
      title: "子メモ",
      icon: "💡",
      parentId: root.id,
      order: 0,
      blocks: [
        {
          type: "paragraph",
          content: [
            { type: PAGE_MENTION_TYPE, props: { pageId: target.id, fallbackTitle: "ターゲット" } },
            {
              type: "link",
              href: `#page=${target.id}`,
              content: [{ type: "text", text: "二重参照", styles: {} }],
            },
          ],
        },
      ],
    });
    const uncached = makePage({
      id: crypto.randomUUID(),
      title: "未取得ページ",
      order: 2,
      // Even if blocks array had stale placeholder data, uncachedIds must exclude it from backlink derivation.
      blocks: [
        {
          type: "paragraph",
          content: [{ type: PAGE_MENTION_TYPE, props: { pageId: target.id, fallbackTitle: "T" } }],
        },
      ],
    });
    // Self-reference inside target must not appear as a backlink.
    target.blocks = [
      {
        type: "paragraph",
        content: [{ type: PAGE_MENTION_TYPE, props: { pageId: target.id, fallbackTitle: "自分" } }],
      },
    ];
    root.blocks = [
      {
        type: "paragraph",
        content: [
          {
            type: "link",
            href: `/${wsId}/pages/${target.id}`,
            content: [{ type: "text", text: "親からのリンク", styles: {} }],
          },
        ],
      },
    ];

    const items = [target, child, root, uncached];
    const uncachedIds = new Set([uncached.id]);

    const direct = derivePageBacklinks({
      items,
      uncachedIds,
      targetPageId: target.id,
      currentWorkspaceId: wsId,
    });
    expect(direct.uncachedCount).toBe(1);
    expect(direct.entries.map((entry) => ({ title: entry.title, path: entry.path }))).toStrictEqual(
      [
        { title: "親ドキュメント", path: "" },
        { title: "子メモ", path: "親ドキュメント" },
      ],
    );

    const index = new PageBacklinkIndex();
    const input = {
      items,
      uncachedIds,
      targetPageId: target.id,
      currentWorkspaceId: wsId,
    };
    const cached = index.derive(input);
    expect(cached).toStrictEqual(direct);
    expect(index.size).toBe(2);
    expect(index.derive({ ...input })).toBe(cached);
    expect(index.derive({ ...input, uncachedIds: new Set() }).uncachedCount).toBe(0);
    expect(index.derive({ ...input, targetPageId: root.id }).entries).toStrictEqual([]);

    // Updating child item identity invalidates its cached outgoing links immediately.
    const childWithoutLink = { ...child, blocks: [{ type: "paragraph", content: "リンク解除" }] };
    const afterUnlink = index.derive({
      items: [target, childWithoutLink, root, uncached],
      uncachedIds,
      targetPageId: target.id,
      currentWorkspaceId: wsId,
    });
    expect(afterUnlink.entries.map((e) => e.item.id)).toStrictEqual([root.id]);

    index.prune(new Set([root.id]));
    expect(index.size).toBe(1);
    index.clear();
    expect(index.size).toBe(0);
  });
});

describe("canTriggerMentionAtSelection", () => {
  it.for([
    { label: "empty paragraph start", inCodeBlock: false, marks: [], before: "", expected: true },
    { label: "after ASCII space", inCodeBlock: false, marks: [], before: " ", expected: true },
    {
      label: "after full-width space",
      inCodeBlock: false,
      marks: [],
      before: "　",
      expected: true,
    },
    {
      label: "after Japanese text",
      inCodeBlock: false,
      marks: [],
      before: "参照は",
      expected: true,
    },
    {
      label: "inside email address",
      inCodeBlock: false,
      marks: [],
      before: "user",
      expected: false,
    },
    { label: "after email dot/plus", inCodeBlock: false, marks: [], before: "a+", expected: false },
    { label: "inside codeBlock", inCodeBlock: true, marks: [], before: "", expected: false },
    {
      label: "inside inline code mark",
      inCodeBlock: false,
      marks: ["code"],
      before: "",
      expected: false,
    },
    {
      label: "inside link mark",
      inCodeBlock: false,
      marks: ["link"],
      before: " ",
      expected: false,
    },
    { label: "inside bold mark", inCodeBlock: false, marks: ["bold"], before: " ", expected: true },
  ])(
    "evaluates @ trigger guard for $label -> $expected",
    ({ inCodeBlock, marks, before, expected }) => {
      expect(
        canTriggerMentionAtSelection({
          inCodeBlock,
          activeMarkNames: marks,
          charBefore: before,
        }),
      ).toBe(expected);
    },
  );
});

describe("buildPageMentionCandidates and large page list performance", () => {
  it("supports Japanese/English/kana/full-width search, path disambiguation, and group partitioning", () => {
    const parent = makePage({ id: crypto.randomUUID(), title: "設計仕様", icon: "📚", order: 0 });
    const childA = makePage({
      id: crypto.randomUUID(),
      title: "セキュリティ境界",
      icon: "🔒",
      parentId: parent.id,
      tags: ["E2EE"],
      order: 0,
    });
    const childB = makePage({
      id: crypto.randomUUID(),
      title: "セキュリティ境界",
      icon: "🌿",
      favorite: true,
      order: 1,
    });

    const emptyQuery = buildPageMentionCandidates({
      items: [parent, childA, childB],
      selectedId: parent.id,
      query: "",
    });
    // Favorite comes first, current page ranked lower when query is empty.
    expect(emptyQuery.candidates[0]?.targetId).toBe(childB.id);
    expect(emptyQuery.candidates.find((c) => c.targetId === parent.id)?.badge).toBe("現在");
    // Same-titled pages are distinguishable via icon and ancestor path subtext.
    expect(emptyQuery.candidates.find((c) => c.targetId === childA.id)?.subtext).toBe("設計仕様");

    // Katakana/hiragana normalization matches Japanese titles.
    const kanaSearch = buildPageMentionCandidates({
      items: [parent, childA, childB],
      selectedId: null,
      query: "せきゅりてぃ",
    });
    expect(kanaSearch.candidates.map((c) => c.targetId)).toStrictEqual([childB.id, childA.id]);

    // Full-width English tag search matches tagged page.
    const tagSearch = buildPageMentionCandidates({
      items: [parent, childA, childB],
      selectedId: null,
      query: "ｅ２ｅｅ",
    });
    expect(tagSearch.candidates.map((c) => c.targetId)).toStrictEqual([childA.id]);

    // Shared group structure supports future #317 member candidates alongside page candidates.
    const grouped = groupMentionCandidates([
      ...tagSearch.candidates,
      {
        key: "member:u1",
        targetId: "u1",
        group: "メンバー",
        title: "山田 太郎",
      },
    ]);
    expect(grouped.map((section) => section.group)).toStrictEqual(["ページ", "メンバー"]);
  });

  it("filters and caps 1,500 workspace pages to MAX_MENTION_RESULTS cleanly", () => {
    const pages: Item[] = Array.from({ length: 1500 }, (_, index) =>
      makePage({
        id: `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
        title: samplePageTitle(index),
        favorite: index === 500,
        order: index,
      }),
    );

    const all = buildPageMentionCandidates({
      items: pages,
      selectedId: pages[0].id,
      query: "",
    });
    expect(all.totalMatches).toBe(1500);
    expect(all.candidates).toHaveLength(MAX_MENTION_RESULTS);
    expect(all.candidates[0]?.targetId).toBe(pages[500].id);

    const filtered = buildPageMentionCandidates({
      items: pages,
      selectedId: pages[0].id,
      query: "ぷろじぇくと",
    });
    expect(filtered.totalMatches).toBe(150);
    expect(filtered.candidates).toHaveLength(MAX_MENTION_RESULTS);
    expect(filtered.candidates.every((c) => c.title.includes("重要プロジェクト設計"))).toBe(true);

    // Backlink derivation across 1,500 pages skips uncached pages and resolves incoming mentions cleanly
    pages[1200] = {
      ...pages[1200],
      blocks: [
        {
          type: "paragraph",
          content: [{ type: PAGE_MENTION_TYPE, props: { pageId: pages[0].id, fallbackTitle: "" } }],
        },
      ],
    };
    const index = new PageBacklinkIndex();
    const backlinks = index.derive({
      items: pages,
      uncachedIds: new Set([pages[10].id, pages[20].id]),
      targetPageId: pages[0].id,
      currentWorkspaceId: null,
    });
    expect(backlinks.uncachedCount).toBe(2);
    expect(backlinks.entries.map((entry) => entry.item.id)).toStrictEqual([pages[1200].id]);
  });
});

function samplePageTitle(index: number) {
  return index % 10 === 0 ? `重要プロジェクト設計 ${index}` : `通常メモ ${index}`;
}

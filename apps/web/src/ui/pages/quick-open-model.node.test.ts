import { expect, it } from "vite-plus/test";
import { matchesPageSearch } from "@/application/pages/page-search.client";
import {
  buildQuickOpenCommands,
  filterQuickOpenCommands,
  isQuickOpenCommandAllowed,
  parseQuickOpenQuery,
  type QuickOpenCommandContext,
} from "@/ui/pages/quick-open-commands";
import {
  buildQuickOpenResults,
  createRecentPageHistory,
  isQuickOpenShortcut,
  MAX_QUICK_OPEN_RESULTS,
  type QuickOpenShortcutEvent,
} from "@/ui/pages/quick-open-model";
import { createItem } from "@veylo/core";

function makePage(
  overrides: Partial<ReturnType<typeof createItem>> & { id: string; title: string },
) {
  return { ...createItem(), ...overrides };
}

it("orders empty query by non-current recent pages, then favorites, then hierarchy, and keeps single page visible", () => {
  const root = makePage({ id: "root", title: "Root", order: 1 });
  const child = makePage({ id: "child", title: "Child", parentId: root.id, order: 1 });
  const fav = makePage({ id: "fav", title: "Favorite", favorite: true, order: 2 });
  const recent = makePage({ id: "recent", title: "Recent", order: 3 });

  const result = buildQuickOpenResults({
    items: [root, child, fav, recent],
    uncachedIds: new Set([recent.id]),
    selectedId: root.id,
    recentIds: [root.id, recent.id, "deleted-id", "foreign-workspace-id"],
    query: "",
    matchesSearch: matchesPageSearch,
  });

  expect(result.entries.map((entry) => entry.item.id)).toStrictEqual([
    recent.id,
    fav.id,
    root.id,
    child.id,
  ]);
  expect(result.entries[0]).toMatchObject({ recent: true, uncached: true, current: false });
  expect(result.entries[2]).toMatchObject({ current: true, recent: true });
  expect(result.entries[3]).toMatchObject({ path: "Root", current: false });
  expect(result.uncachedCount).toBe(1);
  expect(result.totalMatches).toBe(4);

  const single = buildQuickOpenResults({
    items: [root],
    uncachedIds: new Set(),
    selectedId: root.id,
    recentIds: [root.id],
    query: "",
    matchesSearch: matchesPageSearch,
  });
  expect(single.entries.map((entry) => entry.item.id)).toStrictEqual([root.id]);
});

it("ranks query matches by exact title > prefix > substring > tag > body and breaks ties by recency, favorite, then tree order", () => {
  const bodyHit = makePage({
    id: "body",
    title: "Other",
    blocks: [{ type: "paragraph", content: "plan notes" }],
    order: 1,
  });
  const tagHit = makePage({ id: "tag", title: "Archive", tags: ["plan"], order: 2 });
  const subHit = makePage({ id: "sub", title: "Weekly Plan", order: 3 });
  const prefixFav = makePage({ id: "prefix-fav", title: "Plan B", favorite: true, order: 4 });
  const prefixRecent = makePage({ id: "prefix-recent", title: "Plan A", order: 5 });
  const exactHit = makePage({ id: "exact", title: "plan", order: 6 });

  const result = buildQuickOpenResults({
    items: [bodyHit, tagHit, subHit, prefixFav, prefixRecent, exactHit],
    uncachedIds: new Set(),
    selectedId: null,
    recentIds: [prefixRecent.id],
    query: "  PLAN ",
    matchesSearch: matchesPageSearch,
  });

  expect(result.entries.map((entry) => entry.item.id)).toStrictEqual([
    exactHit.id,
    prefixRecent.id,
    prefixFav.id,
    subHit.id,
    tagHit.id,
    bodyHit.id,
  ]);
});

function blockSearchPages() {
  return [
    makePage({
      id: "literal-ja",
      title: "日本語メモ",
      blocks: [{ type: "paragraph", content: "画像についての本文" }],
      order: 1,
    }),
    makePage({
      id: "literal-en",
      title: "English Note",
      blocks: [{ type: "paragraph", content: "image description in body" }],
      order: 2,
    }),
    makePage({
      id: "image-budget",
      title: "Budget Diagram",
      blocks: [
        { type: "paragraph", content: "quarterly budget notes" },
        { type: "image", props: { url: "veylo-file:image-1", alt: "構成図" } },
      ],
      order: 3,
    }),
    makePage({
      id: "image-other",
      title: "Other Diagram",
      blocks: [
        { type: "paragraph", content: "unrelated notes" },
        { type: "image", props: { url: "veylo-file:image-2", alt: "組織図" } },
      ],
      order: 4,
    }),
    makePage({
      id: "code-ts",
      title: "TypeScript Sample",
      blocks: [{ type: "codeBlock", props: { language: "ts" } }],
      order: 5,
    }),
    makePage({
      id: "code-py",
      title: "Python Sample",
      blocks: [{ type: "codeBlock", props: { language: "py" } }],
      order: 6,
    }),
    makePage({
      id: "budget-only",
      title: "Budget Notes",
      blocks: [{ type: "paragraph", content: "quarterly budget" }],
      order: 7,
    }),
  ];
}

it.for([
  { query: "画像", expected: ["literal-ja"] },
  { query: "image", expected: ["literal-en"] },
  { query: "has:image", expected: ["image-budget", "image-other"] },
  { query: "has:image:構成図", expected: ["image-budget"] },
  { query: "has:image:組織", expected: ["image-other"] },
  { query: "has:image:unmatched", expected: [] },
  { query: "has:code", expected: ["code-ts", "code-py"] },
  { query: "has:code:ts", expected: ["code-ts"] },
  { query: "has:code:python", expected: ["code-py"] },
  { query: "has:image:構成図 budget", expected: ["image-budget"] },
  { query: "budget has:image", expected: ["image-budget"] },
  { query: "has:code:ts budget", expected: [] },
])(
  "separates block filter '$query' from literal body text and combines it with body search",
  ({ query, expected }) => {
    const result = buildQuickOpenResults({
      items: blockSearchPages(),
      uncachedIds: new Set(),
      selectedId: null,
      recentIds: [],
      query,
      matchesSearch: matchesPageSearch,
    });
    expect(result.entries.map((entry) => entry.item.id)).toStrictEqual(expected);
  },
);

it("formats multi-level hierarchy paths, tolerates missing parents and cycles, and caps results at 50", () => {
  const grand = makePage({ id: "grand", title: "", order: 1 });
  const parent = makePage({ id: "parent", title: "業務", parentId: grand.id, order: 1 });
  const leaf = makePage({ id: "leaf", title: "議事録", parentId: parent.id, order: 1 });
  const orphan = makePage({ id: "orphan", title: "Orphan", parentId: "missing", order: 2 });
  const cycleA = makePage({ id: "cycle-a", title: "Cycle A", parentId: "cycle-b", order: 3 });
  const cycleB = makePage({ id: "cycle-b", title: "Cycle B", parentId: "cycle-a", order: 4 });

  const items = [
    grand,
    parent,
    leaf,
    orphan,
    cycleA,
    cycleB,
    ...Array.from({ length: 1050 }, (_, index) =>
      makePage({ id: `page-${index}`, title: `Page ${index}`, order: index + 10 }),
    ),
  ];

  const hierarchyResult = buildQuickOpenResults({
    items: [grand, parent, leaf, orphan, cycleA, cycleB],
    uncachedIds: new Set(),
    selectedId: null,
    recentIds: [],
    query: "",
    matchesSearch: matchesPageSearch,
  });

  const leafEntry = hierarchyResult.entries.find((entry) => entry.item.id === leaf.id);
  expect(leafEntry?.path).toBe("無題 / 業務");
  const orphanEntry = hierarchyResult.entries.find((entry) => entry.item.id === orphan.id);
  expect(orphanEntry?.path).toBe("");
  const cycleEntry = hierarchyResult.entries.find((entry) => entry.item.id === cycleA.id);
  expect(cycleEntry?.path).toBe("Cycle B");

  const largeResult = buildQuickOpenResults({
    items,
    uncachedIds: new Set(),
    selectedId: null,
    recentIds: [],
    query: "",
    matchesSearch: matchesPageSearch,
  });

  expect(largeResult.totalMatches).toBe(items.length);
  expect(largeResult.entries).toHaveLength(MAX_QUICK_OPEN_RESULTS);
});

it("tracks unlocked recent page IDs and clears them on lock, workspace switch, account switch, or session invalidation", () => {
  const history = createRecentPageHistory(3);
  const base = {
    phase: "open" as const,
    accountId: "acc-1",
    workspaceId: "ws-1",
    selected: "p-1",
    session: { userId: "acc-1", deviceId: "dev-1", approved: true },
  };

  history.record(base);
  history.record({ ...base, selected: "p-2" });
  history.record({ ...base, selected: "p-3" });
  history.record({ ...base, selected: "p-1" });
  history.record({ ...base, selected: "p-4" });
  expect(history.ids(base)).toStrictEqual(["p-4", "p-1", "p-3"]);

  // Same user but deviceId change invalidates session and clears history synchronously
  const otherDevice = {
    ...base,
    selected: "p-4",
    session: { userId: "acc-1", deviceId: "dev-2", approved: true },
  };
  expect(history.ids(otherDevice)).toStrictEqual([]);
  history.record(otherDevice);
  expect(history.ids(otherDevice)).toStrictEqual([]);
  history.record(otherDevice);
  expect(history.ids(otherDevice)).toStrictEqual([]);
  history.record({ ...otherDevice, selected: "p-5" });
  expect(history.ids(otherDevice)).toStrictEqual(["p-5"]);

  // Same user and device but approved true -> false invalidates session and clears history synchronously
  const revoked = {
    ...otherDevice,
    selected: "p-5",
    session: { userId: "acc-1", deviceId: "dev-2", approved: false },
  };
  expect(history.ids(revoked)).toStrictEqual([]);
  history.record(revoked);
  expect(history.ids(revoked)).toStrictEqual([]);

  // Same user and device becoming approved (false -> true) does not drop newly recorded history
  history.record({ ...revoked, selected: "p-6" });
  const reapproved = {
    ...revoked,
    selected: "p-6",
    session: { userId: "acc-1", deviceId: "dev-2", approved: true },
  };
  history.record(reapproved);
  expect(history.ids(reapproved)).toStrictEqual(["p-6"]);

  // Dropping session to null while open clears history synchronously
  const signedOut = { ...reapproved, session: null };
  expect(history.ids(signedOut)).toStrictEqual([]);
  history.record(signedOut);
  expect(history.ids(signedOut)).toStrictEqual([]);

  // Workspace switch resets history immediately
  const ws2 = { ...base, workspaceId: "ws-2", selected: "p-9" };
  expect(history.ids(ws2)).toStrictEqual([]);
  history.record(ws2);
  expect(history.ids(ws2)).toStrictEqual(["p-9"]);

  // Account switch resets history
  const acc2 = {
    ...ws2,
    accountId: "acc-2",
    session: { userId: "acc-2", deviceId: "dev-9", approved: true },
    selected: "p-10",
  };
  expect(history.ids(acc2)).toStrictEqual([]);
  history.record(acc2);
  expect(history.ids(acc2)).toStrictEqual(["p-10"]);

  // Lock clears history
  history.record({ ...acc2, phase: "locked", selected: null });
  expect(history.ids(acc2)).toStrictEqual([]);

  // Explicit clear empties history
  history.record(base);
  expect(history.ids(base)).toStrictEqual(["p-1"]);
  history.clear();
  expect(history.ids(base)).toStrictEqual([]);
});

function makeShortcutEvent(init: Partial<QuickOpenShortcutEvent> = {}): QuickOpenShortcutEvent {
  return {
    key: init.key ?? "k",
    ctrlKey: init.ctrlKey ?? false,
    metaKey: init.metaKey ?? false,
    altKey: init.altKey ?? false,
    shiftKey: init.shiftKey ?? false,
    isComposing: init.isComposing ?? false,
    repeat: init.repeat ?? false,
    defaultPrevented: init.defaultPrevented ?? false,
  };
}

it("matches only unmodified Ctrl+K or Cmd+K keyboard shortcuts", () => {
  expect(isQuickOpenShortcut(makeShortcutEvent({ ctrlKey: true, key: "k" }))).toBe(true);
  expect(isQuickOpenShortcut(makeShortcutEvent({ ctrlKey: true, key: "K" }))).toBe(true);
  expect(isQuickOpenShortcut(makeShortcutEvent({ metaKey: true, key: "k" }))).toBe(true);

  expect(isQuickOpenShortcut(makeShortcutEvent({ ctrlKey: true, defaultPrevented: true }))).toBe(
    false,
  );
  expect(isQuickOpenShortcut(makeShortcutEvent({ ctrlKey: true, isComposing: true }))).toBe(false);
  expect(isQuickOpenShortcut(makeShortcutEvent({ ctrlKey: true, repeat: true }))).toBe(false);
  expect(isQuickOpenShortcut(makeShortcutEvent({ ctrlKey: true, altKey: true }))).toBe(false);
  expect(isQuickOpenShortcut(makeShortcutEvent({ ctrlKey: true, shiftKey: true }))).toBe(false);
  expect(isQuickOpenShortcut(makeShortcutEvent({ ctrlKey: true, metaKey: true }))).toBe(false);
  expect(isQuickOpenShortcut(makeShortcutEvent({ key: "k" }))).toBe(false);
  expect(isQuickOpenShortcut(makeShortcutEvent({ ctrlKey: true, key: "p" }))).toBe(false);
});

function makeCommandContext(
  overrides: Partial<QuickOpenCommandContext> = {},
): QuickOpenCommandContext {
  return {
    readOnly: false,
    sharedWorkspace: false,
    dark: false,
    selectedItem: makePage({ id: "selected-page", title: "Current" }),
    selectedUncached: false,
    canShareLink: true,
    ...overrides,
  };
}

it.for([
  { query: "", expected: { mode: "pages", search: "" } },
  { query: "  roadmap ", expected: { mode: "pages", search: "roadmap" } },
  { query: ">", expected: { mode: "commands", search: "" } },
  { query: "  >  テーマ ", expected: { mode: "commands", search: "テーマ" } },
  { query: "＞ロック", expected: { mode: "commands", search: "ロック" } },
])("parses quick open query '$query' into mode and search text", ({ query, expected }) => {
  expect(parseQuickOpenQuery(query)).toStrictEqual(expected);
});

it("filters executable commands by workspace permissions, lock state, uncached body, and personal/shared scope", () => {
  const personalEditable = makeCommandContext();
  const personalIds = buildQuickOpenCommands(personalEditable).map((command) => command.id);
  expect(personalIds).toStrictEqual([
    "new-page",
    "daily-note",
    "toggle-lock-page",
    "toggle-favorite-page",
    "duplicate-page",
    "delete-page",
    "export-markdown",
    "page-history",
    "share-link",
    "import-markdown",
    "open-trash",
    "open-offline",
    "open-settings",
    "open-workspaces",
    "toggle-theme",
    "lock-vault",
  ]);

  const lockedFavoriteDark = makeCommandContext({
    dark: true,
    selectedItem: makePage({ id: "locked", title: "Locked", locked: true, favorite: true }),
  });
  const lockedCommands = buildQuickOpenCommands(lockedFavoriteDark);
  expect(lockedCommands.map((command) => command.id)).not.toContain("delete-page");
  expect(isQuickOpenCommandAllowed("delete-page", lockedFavoriteDark)).toBe(false);
  expect(lockedCommands.find((command) => command.id === "toggle-lock-page")?.label).toBe(
    "ページのロックを解除",
  );
  expect(lockedCommands.find((command) => command.id === "toggle-favorite-page")?.label).toBe(
    "お気に入りから外す",
  );
  expect(lockedCommands.find((command) => command.id === "toggle-theme")?.label).toBe(
    "ライトテーマに切り替え",
  );

  const readOnlyContext = makeCommandContext({ readOnly: true, canShareLink: false });
  expect(buildQuickOpenCommands(readOnlyContext).map((command) => command.id)).toStrictEqual([
    "export-markdown",
    "page-history",
    "open-trash",
    "open-offline",
    "open-settings",
    "open-workspaces",
    "toggle-theme",
    "lock-vault",
  ]);
  expect(isQuickOpenCommandAllowed("new-page", readOnlyContext)).toBe(false);
  expect(isQuickOpenCommandAllowed("toggle-lock-page", readOnlyContext)).toBe(false);
  expect(isQuickOpenCommandAllowed("import-markdown", readOnlyContext)).toBe(false);

  const sharedContext = makeCommandContext({ sharedWorkspace: true, canShareLink: false });
  const sharedCommands = buildQuickOpenCommands(sharedContext);
  expect(sharedCommands.map((command) => command.id)).not.toContain("share-link");
  expect(sharedCommands.find((command) => command.id === "open-workspaces")?.label).toBe(
    "共有ワークスペースの設定を開く",
  );

  const uncachedContext = makeCommandContext({ selectedUncached: true });
  expect(buildQuickOpenCommands(uncachedContext).map((command) => command.id)).toStrictEqual([
    "new-page",
    "daily-note",
    "export-markdown",
    "page-history",
    "import-markdown",
    "open-trash",
    "open-offline",
    "open-settings",
    "open-workspaces",
    "toggle-theme",
    "lock-vault",
  ]);

  const noSelectionContext = makeCommandContext({ selectedItem: null });
  expect(buildQuickOpenCommands(noSelectionContext).map((command) => command.id)).toStrictEqual([
    "new-page",
    "daily-note",
    "import-markdown",
    "open-trash",
    "open-offline",
    "open-settings",
    "open-workspaces",
    "toggle-theme",
    "lock-vault",
  ]);
});

it("matches commands across kana, NFKC width, and English aliases and separates > command mode from page search", () => {
  const commands = buildQuickOpenCommands(makeCommandContext());
  expect(filterQuickOpenCommands(commands, "ＭＡＲＫＤＯＷＮ").map((c) => c.id)).toStrictEqual([
    "export-markdown",
    "import-markdown",
  ]);
  expect(filterQuickOpenCommands(commands, "ごみばこ").map((c) => c.id)).toStrictEqual([
    "open-trash",
  ]);
  expect(filterQuickOpenCommands(commands, "ゴミ箱").map((c) => c.id)).toStrictEqual([
    "open-trash",
    "delete-page",
  ]);
  expect(filterQuickOpenCommands(commands, "てーま").map((c) => c.id)).toStrictEqual([
    "toggle-theme",
  ]);

  const pages = [
    makePage({ id: "p-1", title: "設定メモ", order: 1 }),
    makePage({ id: "p-2", title: "議事録", order: 2 }),
  ];

  // Empty query returns pages only
  const empty = buildQuickOpenResults({
    items: pages,
    uncachedIds: new Set(["p-2"]),
    selectedId: "p-1",
    recentIds: [],
    commands,
    query: "",
    matchesSearch: matchesPageSearch,
  });
  expect(empty.mode).toBe("pages");
  expect(empty.entries).toHaveLength(2);
  expect(empty.commands).toHaveLength(0);
  expect(empty.uncachedCount).toBe(1);

  // Regular query returns both matching pages and matching commands for section separation
  const mixed = buildQuickOpenResults({
    items: pages,
    uncachedIds: new Set(),
    selectedId: "p-1",
    recentIds: [],
    commands,
    query: "設定",
    matchesSearch: matchesPageSearch,
  });
  expect(mixed.mode).toBe("pages");
  expect(mixed.entries.map((entry) => entry.item.id)).toStrictEqual(["p-1"]);
  expect(mixed.commands.map((command) => command.id)).toStrictEqual([
    "open-settings",
    "open-workspaces",
  ]);

  // '>' prefix switches to command-only mode without page entries or uncached footer noise
  const commandOnly = buildQuickOpenResults({
    items: pages,
    uncachedIds: new Set(["p-2"]),
    selectedId: "p-1",
    recentIds: [],
    commands,
    query: "> 設定",
    matchesSearch: matchesPageSearch,
  });
  expect(commandOnly.mode).toBe("commands");
  expect(commandOnly.entries).toHaveLength(0);
  expect(commandOnly.totalMatches).toBe(0);
  expect(commandOnly.uncachedCount).toBe(0);
  expect(commandOnly.commands.map((command) => command.id)).toStrictEqual([
    "open-settings",
    "open-workspaces",
  ]);
});

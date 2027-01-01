import { normalizeCommandQuery } from "@/ui/editor/editor-command-filter";
import { type IconName } from "@/ui/primitives/icon";
import { type Item } from "@veylo/core";

export type QuickOpenCommandId =
  | "new-page"
  | "daily-note"
  | "toggle-lock-page"
  | "toggle-favorite-page"
  | "duplicate-page"
  | "delete-page"
  | "export-markdown"
  | "page-history"
  | "share-link"
  | "import-markdown"
  | "open-trash"
  | "open-offline"
  | "open-settings"
  | "open-workspaces"
  | "toggle-theme"
  | "lock-vault";

export type QuickOpenQueryMode = "pages" | "commands";

export type QuickOpenCommand = {
  id: QuickOpenCommandId;
  label: string;
  icon: IconName;
  keywords: readonly string[];
};

export type QuickOpenCommandContext = {
  readOnly: boolean;
  sharedWorkspace: boolean;
  dark: boolean;
  selectedItem: Pick<Item, "id" | "title" | "favorite" | "locked" | "template"> | null;
  selectedUncached: boolean;
  canShareLink: boolean;
};

type CommandDefinition = {
  id: QuickOpenCommandId;
  allowed: (context: QuickOpenCommandContext) => boolean;
  build: (context: QuickOpenCommandContext) => QuickOpenCommand;
};

function canMutateSelectedPage(context: QuickOpenCommandContext): boolean {
  return context.selectedItem !== null && !context.readOnly && !context.selectedUncached;
}

const COMMAND_DEFINITIONS: readonly CommandDefinition[] = [
  {
    id: "new-page",
    allowed: (context) => !context.readOnly,
    build: () => ({
      id: "new-page",
      label: "新しいページを作成",
      icon: "plus",
      keywords: [
        "new",
        "create",
        "add",
        "page",
        "note",
        "新規",
        "しんき",
        "作成",
        "追加",
        "ページ",
        "メモ",
      ],
    }),
  },
  {
    id: "daily-note",
    allowed: (context) => !context.readOnly,
    build: () => ({
      id: "daily-note",
      label: "今日のノートを開く",
      icon: "calendar",
      keywords: ["daily", "today", "デイリーノート", "きょう", "日記"],
    }),
  },
  {
    id: "toggle-lock-page",
    allowed: canMutateSelectedPage,
    build: (context) => {
      const locked = Boolean(context.selectedItem?.locked);
      return {
        id: "toggle-lock-page",
        label: locked ? "ページのロックを解除" : "ページをロック",
        icon: locked ? "unlock" : "lock",
        keywords: [
          "lock",
          "unlock",
          "protect",
          "readonly",
          "page",
          "ロック",
          "解除",
          "編集ロック",
          "保護",
        ],
      };
    },
  },
  {
    id: "toggle-favorite-page",
    allowed: canMutateSelectedPage,
    build: (context) => {
      const favorite = Boolean(context.selectedItem?.favorite);
      return {
        id: "toggle-favorite-page",
        label: favorite ? "お気に入りから外す" : "お気に入りに追加",
        icon: "star",
        keywords: ["favorite", "star", "pin", "お気に入り", "スター", "ピン", "解除"],
      };
    },
  },
  {
    id: "duplicate-page",
    allowed: canMutateSelectedPage,
    build: () => ({
      id: "duplicate-page",
      label: "ページを複製",
      icon: "copy",
      keywords: ["duplicate", "copy", "clone", "page", "複製", "ふくせい", "コピー"],
    }),
  },
  {
    id: "delete-page",
    allowed: (context) => canMutateSelectedPage(context) && !context.selectedItem?.locked,
    build: () => ({
      id: "delete-page",
      label: "ページをゴミ箱へ移動",
      icon: "trash",
      keywords: ["delete", "remove", "trash", "削除", "さくじょ", "ゴミ箱", "ごみ箱"],
    }),
  },
  {
    id: "export-markdown",
    allowed: (context) => context.selectedItem !== null,
    build: () => ({
      id: "export-markdown",
      label: "Markdownを書き出す",
      icon: "download",
      keywords: [
        "markdown",
        "md",
        "export",
        "download",
        "zip",
        "マークダウン",
        "書き出し",
        "書出",
        "エクスポート",
        "ダウンロード",
      ],
    }),
  },
  {
    id: "page-history",
    allowed: (context) => context.selectedItem !== null,
    build: () => ({
      id: "page-history",
      label: "変更履歴を開く",
      icon: "history",
      keywords: ["history", "revision", "version", "変更履歴", "履歴", "りれき", "バージョン"],
    }),
  },
  {
    id: "share-link",
    allowed: (context) => canMutateSelectedPage(context) && context.canShareLink,
    build: () => ({
      id: "share-link",
      label: "閲覧リンクを管理",
      icon: "link",
      keywords: ["share", "link", "publish", "閲覧リンク", "共有", "きょうゆう", "リンク", "公開"],
    }),
  },
  {
    id: "import-markdown",
    allowed: (context) => !context.readOnly,
    build: () => ({
      id: "import-markdown",
      label: "Markdown・Obsidian・Notionからインポート",
      icon: "upload",
      keywords: ["import", "markdown", "obsidian", "notion", "インポート", "取り込み", "読込"],
    }),
  },
  {
    id: "open-trash",
    allowed: () => true,
    build: () => ({
      id: "open-trash",
      label: "ゴミ箱を開く",
      icon: "trash",
      keywords: [
        "trash",
        "bin",
        "deleted",
        "restore",
        "ゴミ箱",
        "ごみ箱",
        "ごみばこ",
        "削除済み",
        "復元",
      ],
    }),
  },
  {
    id: "open-offline",
    allowed: () => true,
    build: () => ({
      id: "open-offline",
      label: "オフライン利用を開く",
      icon: "download",
      keywords: ["offline", "cache", "download", "オフライン", "端末保存", "キャッシュ"],
    }),
  },
  {
    id: "open-settings",
    allowed: () => true,
    build: () => ({
      id: "open-settings",
      label: "設定とセキュリティを開く",
      icon: "settings",
      keywords: [
        "settings",
        "preferences",
        "security",
        "backup",
        "設定",
        "せってい",
        "セキュリティ",
        "バックアップ",
      ],
    }),
  },
  {
    id: "open-workspaces",
    allowed: () => true,
    build: (context) => ({
      id: "open-workspaces",
      label: context.sharedWorkspace
        ? "共有ワークスペースの設定を開く"
        : "ワークスペースの設定を開く",
      icon: "settings",
      keywords: [
        "workspace",
        "workspaces",
        "share",
        "members",
        "ワークスペース",
        "共有",
        "メンバー",
      ],
    }),
  },
  {
    id: "toggle-theme",
    allowed: () => true,
    build: (context) => ({
      id: "toggle-theme",
      label: context.dark ? "ライトテーマに切り替え" : "ダークテーマに切り替え",
      icon: context.dark ? "sun" : "moon",
      keywords: [
        "theme",
        "dark",
        "light",
        "mode",
        "appearance",
        "テーマ",
        "ダーク",
        "ライト",
        "外観",
        "切り替え",
        "切替",
      ],
    }),
  },
  {
    id: "lock-vault",
    allowed: () => true,
    build: () => ({
      id: "lock-vault",
      label: "保管庫をロック",
      icon: "lock",
      keywords: ["lock", "vault", "signout", "保管庫", "ほかんこ", "ロック", "施錠"],
    }),
  },
];

const DEFINITION_BY_ID = new Map<QuickOpenCommandId, CommandDefinition>(
  COMMAND_DEFINITIONS.map((definition) => [definition.id, definition]),
);

/** Parse quick-open input into page search or `>` command palette mode. */
export function parseQuickOpenQuery(query: string): { mode: QuickOpenQueryMode; search: string } {
  const trimmedStart = query.trimStart();
  if (trimmedStart.startsWith(">") || trimmedStart.startsWith("＞")) {
    return { mode: "commands", search: trimmedStart.slice(1).trim() };
  }
  return { mode: "pages", search: trimmedStart.trim() };
}

/** Build the ordered list of commands executable under the current permissions and state. */
export function buildQuickOpenCommands(context: QuickOpenCommandContext): QuickOpenCommand[] {
  const commands: QuickOpenCommand[] = [];
  for (const definition of COMMAND_DEFINITIONS) {
    if (definition.allowed(context)) commands.push(definition.build(context));
  }
  return commands;
}

/** Re-verify command permission against the latest vault state right before execution. */
export function isQuickOpenCommandAllowed(
  id: QuickOpenCommandId,
  context: QuickOpenCommandContext,
): boolean {
  return DEFINITION_BY_ID.get(id)?.allowed(context) ?? false;
}

function scoreCommandText(value: string, query: string, compactQuery: string): number {
  const normalized = normalizeCommandQuery(value);
  const compact = normalized.replaceAll(" ", "");
  if (normalized === query || compact === compactQuery) return 0;
  if (normalized.startsWith(query) || compact.startsWith(compactQuery)) return 1;
  if (normalized.includes(query) || compact.includes(compactQuery)) return 2;
  return 5;
}

function rankQuickOpenCommand(
  command: QuickOpenCommand,
  query: string,
  compactQuery: string,
): number {
  const labelScore = scoreCommandText(command.label, query, compactQuery);
  if (labelScore <= 2) return labelScore;
  let keywordScore = 5;
  for (const keyword of command.keywords) {
    const score = scoreCommandText(keyword, query, compactQuery);
    if (score < keywordScore) keywordScore = score;
  }
  if (keywordScore <= 1) return 3;
  return keywordScore === 2 ? 4 : 5;
}

/** Filter and rank executable commands using NFKC, case-insensitive, and kana normalization. */
export function filterQuickOpenCommands(
  commands: readonly QuickOpenCommand[],
  query: string,
): QuickOpenCommand[] {
  const normalized = normalizeCommandQuery(query);
  if (!normalized) return [...commands];
  const compactQuery = normalized.replaceAll(" ", "");
  const ranked: { command: QuickOpenCommand; rank: number; order: number }[] = [];
  for (const [order, command] of commands.entries()) {
    const rank = rankQuickOpenCommand(command, normalized, compactQuery);
    if (rank < 5) ranked.push({ command, rank, order });
  }
  return ranked
    .toSorted((a, b) => a.rank - b.rank || a.order - b.order)
    .map((item) => item.command);
}

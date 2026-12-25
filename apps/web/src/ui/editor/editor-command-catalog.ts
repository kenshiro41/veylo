import type { CalloutVariant } from "@/application/pages/editor-block-models";
import type { EditorCommandGroup } from "@/ui/editor/editor-command-filter";
import { type IconName } from "@/ui/primitives/icon";

type CommandBlockSpec =
  | { type: "paragraph" }
  | { type: "heading"; props: { level: 1 | 2 | 3 | 4 | 5 | 6; isToggleable?: boolean } }
  | { type: "bulletListItem" }
  | { type: "numberedListItem" }
  | { type: "checkListItem" }
  | { type: "toggleListItem" }
  | { type: "quote" }
  | { type: "callout"; props: { variant: CalloutVariant } }
  | { type: "tableOfContents" }
  | { type: "divider" }
  | { type: "codeBlock" }
  | { type: "image" }
  | { type: "video" }
  | { type: "audio" }
  | { type: "file" };

export type CommandDefinition = {
  key: string;
  title: string;
  group: EditorCommandGroup;
  aliases: readonly string[];
  shortcut?: string;
  iconName: IconName;
  blockSpec?: CommandBlockSpec;
  openFilePanel?: boolean;
  kind?: "emoji" | "table";
};

export const BLOCK_TYPE_DEFINITIONS: readonly CommandDefinition[] = [
  {
    key: "paragraph",
    title: "標準テキスト",
    group: "基本",
    aliases: ["p", "text", "paragraph", "body", "テキスト", "本文", "段落", "だんらく"],
    shortcut: "Mod-Alt-0",
    iconName: "text",
    blockSpec: { type: "paragraph" },
  },
  {
    key: "heading",
    title: "見出し 1",
    group: "基本",
    aliases: [
      "h",
      "h1",
      "#",
      "heading",
      "heading1",
      "title",
      "見出し1",
      "見出し１",
      "大見出し",
      "みだし",
    ],
    shortcut: "Mod-Alt-1",
    iconName: "heading1",
    blockSpec: { type: "heading", props: { level: 1 } },
  },
  {
    key: "heading_2",
    title: "見出し 2",
    group: "基本",
    aliases: ["h2", "##", "heading2", "subheading", "見出し2", "見出し２", "中見出し", "みだし"],
    shortcut: "Mod-Alt-2",
    iconName: "heading2",
    blockSpec: { type: "heading", props: { level: 2 } },
  },
  {
    key: "heading_3",
    title: "見出し 3",
    group: "基本",
    aliases: ["h3", "###", "heading3", "subheading", "見出し3", "見出し３", "小見出し", "みだし"],
    shortcut: "Mod-Alt-3",
    iconName: "heading3",
    blockSpec: { type: "heading", props: { level: 3 } },
  },
  {
    key: "bullet_list",
    title: "箇条書き",
    group: "基本",
    aliases: [
      "ul",
      "li",
      "-",
      "*",
      "bullet",
      "bulletlist",
      "list",
      "リスト",
      "箇条書きリスト",
      "かじょうがき",
    ],
    shortcut: "Mod-Shift-8",
    iconName: "bulletList",
    blockSpec: { type: "bulletListItem" },
  },
  {
    key: "numbered_list",
    title: "番号付きリスト",
    group: "基本",
    aliases: [
      "ol",
      "li",
      "1.",
      "numbered",
      "numberedlist",
      "ordered",
      "list",
      "リスト",
      "番号付リスト",
      "ばんごう",
    ],
    shortcut: "Mod-Shift-7",
    iconName: "numberedList",
    blockSpec: { type: "numberedListItem" },
  },
  {
    key: "check_list",
    title: "チェックリスト",
    group: "基本",
    aliases: [
      "todo",
      "task",
      "checkbox",
      "checklist",
      "[]",
      "ul",
      "list",
      "タスク",
      "チェック",
      "ちぇっくりすと",
    ],
    shortcut: "Mod-Shift-9",
    iconName: "checkList",
    blockSpec: { type: "checkListItem" },
  },
  {
    key: "toggle_list",
    title: "折りたたみリスト",
    group: "基本",
    aliases: [
      "toggle",
      "collapsible",
      "accordion",
      "details",
      "list",
      "トグル",
      "折りたたみ",
      "おりたたみ",
    ],
    shortcut: "Mod-Shift-6",
    iconName: "toggleList",
    blockSpec: { type: "toggleListItem" },
  },
  {
    key: "quote",
    title: "引用",
    group: "基本",
    aliases: ["quote", "blockquote", "bq", ">", "引用文", "いんよう"],
    iconName: "quote",
    blockSpec: { type: "quote" },
  },
  {
    key: "callout",
    title: "コールアウト",
    group: "基本",
    aliases: [
      "callout",
      "note",
      "info",
      "tip",
      "warning",
      "alert",
      "コールアウト",
      "注釈",
      "メモ",
      "ちゅうい",
    ],
    iconName: "info",
    blockSpec: { type: "callout", props: { variant: "info" } },
  },
  {
    key: "divider",
    title: "区切り線",
    group: "基本",
    aliases: ["divider", "hr", "---", "line", "separator", "区切り", "水平線", "くぎり"],
    iconName: "divider",
    blockSpec: { type: "divider" },
  },
  {
    key: "image",
    title: "画像",
    group: "メディア",
    aliases: ["image", "img", "photo", "picture", "media", "upload", "写真", "がぞう", "しゃしん"],
    iconName: "image",
    blockSpec: { type: "image" },
    openFilePanel: true,
  },
  {
    key: "video",
    title: "ビデオ",
    group: "メディア",
    aliases: ["video", "movie", "mp4", "film", "media", "upload", "動画", "どうが"],
    iconName: "video",
    blockSpec: { type: "video" },
    openFilePanel: true,
  },
  {
    key: "audio",
    title: "オーディオ",
    group: "メディア",
    aliases: ["audio", "sound", "music", "mp3", "media", "upload", "音声", "音楽", "おんせい"],
    iconName: "audio",
    blockSpec: { type: "audio" },
    openFilePanel: true,
  },
  {
    key: "file",
    title: "ファイル",
    group: "メディア",
    aliases: ["file", "attachment", "upload", "embed", "media", "添付", "てんぷ"],
    iconName: "file",
    blockSpec: { type: "file" },
    openFilePanel: true,
  },
  {
    key: "table",
    title: "表",
    group: "高度なブロック",
    aliases: ["table", "grid", "テーブル", "ひょう"],
    iconName: "table",
    kind: "table",
  },
  {
    key: "table_of_contents",
    title: "目次",
    group: "高度なブロック",
    aliases: ["toc", "table of contents", "outline", "index", "目次", "もくじ", "アウトライン"],
    iconName: "toc",
    blockSpec: { type: "tableOfContents" },
  },
  {
    key: "code_block",
    title: "コードブロック",
    group: "高度なブロック",
    aliases: ["code", "codeblock", "pre", "snippet", "```", "コード", "ソース"],
    shortcut: "Mod-Alt-c",
    iconName: "code",
    blockSpec: { type: "codeBlock" },
  },
  {
    key: "toggle_heading",
    title: "折りたたみ見出し 1",
    group: "高度なブロック",
    aliases: [
      "h1",
      "toggle",
      "toggleheading",
      "heading1",
      "折りたたみ見出し1",
      "折りたたみ見出し１",
      "トグル見出し",
    ],
    iconName: "heading1",
    blockSpec: { type: "heading", props: { level: 1, isToggleable: true } },
  },
  {
    key: "toggle_heading_2",
    title: "折りたたみ見出し 2",
    group: "高度なブロック",
    aliases: [
      "h2",
      "toggle",
      "toggleheading2",
      "heading2",
      "折りたたみ見出し2",
      "折りたたみ見出し２",
      "トグル見出し",
    ],
    iconName: "heading2",
    blockSpec: { type: "heading", props: { level: 2, isToggleable: true } },
  },
  {
    key: "toggle_heading_3",
    title: "折りたたみ見出し 3",
    group: "高度なブロック",
    aliases: [
      "h3",
      "toggle",
      "toggleheading3",
      "heading3",
      "折りたたみ見出し3",
      "折りたたみ見出し３",
      "トグル見出し",
    ],
    iconName: "heading3",
    blockSpec: { type: "heading", props: { level: 3, isToggleable: true } },
  },
  {
    key: "heading_4",
    title: "見出し 4",
    group: "高度なブロック",
    aliases: ["h4", "heading4", "見出し4", "見出し４", "小見出し4"],
    shortcut: "Mod-Alt-4",
    iconName: "heading4",
    blockSpec: { type: "heading", props: { level: 4 } },
  },
  {
    key: "heading_5",
    title: "見出し 5",
    group: "高度なブロック",
    aliases: ["h5", "heading5", "見出し5", "見出し５", "小見出し5"],
    shortcut: "Mod-Alt-5",
    iconName: "heading5",
    blockSpec: { type: "heading", props: { level: 5 } },
  },
  {
    key: "heading_6",
    title: "見出し 6",
    group: "高度なブロック",
    aliases: ["h6", "heading6", "見出し6", "見出し６", "小見出し6"],
    shortcut: "Mod-Alt-6",
    iconName: "heading6",
    blockSpec: { type: "heading", props: { level: 6 } },
  },
  {
    key: "emoji",
    title: "絵文字",
    group: "高度なブロック",
    aliases: ["emoji", "emoticon", "smile", "顔文字", "えもじ"],
    iconName: "emoji",
    kind: "emoji",
  },
];

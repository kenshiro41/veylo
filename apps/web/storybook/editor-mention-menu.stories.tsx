import type { Meta, StoryObj } from "@storybook/react-vite";
import { useState } from "react";
import { type BacklinkEntry } from "@/application/pages/page-links-model";
import {
  EditorMentionMenuView,
  type MentionCandidateView,
} from "@/ui/editor/editor-mention-menu.client";
import { PageBacklinksSectionView } from "@/ui/editor/page-backlinks.client";
import { type Item } from "@veylo/core";
import styles from "@/ui/editor/editor-theme.module.css";

function samplePage(id: string, title: string, icon = "📄"): Item {
  return {
    id,
    kind: "notes",
    title,
    icon,
    tags: [],
    favorite: false,
    locked: false,
    parentId: null,
    order: 0,
    blocks: [],
  };
}

const sampleCandidates: MentionCandidateView[] = [
  {
    key: "page:roadmap",
    targetId: "00000000-0000-4000-8000-000000000001",
    group: "ページ",
    title: "製品ロードマップ",
    glyph: "📚",
  },
  {
    key: "page:spec",
    targetId: "00000000-0000-4000-8000-000000000002",
    group: "ページ",
    title: "内部ページリンクの仕様",
    glyph: "💡",
    subtext: "製品ロードマップ / 設計",
  },
  {
    key: "page:current",
    targetId: "00000000-0000-4000-8000-000000000003",
    group: "ページ",
    title: "定例ミーティングメモ",
    glyph: "🌿",
    badge: "現在",
    current: true,
  },
];

const longCandidates: MentionCandidateView[] = [
  {
    key: "page:long-1",
    targetId: "00000000-0000-4000-8000-000000000010",
    group: "ページ",
    title:
      "とても長い日本語のページタイトルでもメンション候補メニュー内で横溢れせず折り返して識別できるサンプルページ",
    glyph: "📚",
    subtext: "長い親階層タイトルA / 長い中間階層タイトルB / サブセクションC",
  },
  {
    key: "page:long-2",
    targetId: "00000000-0000-4000-8000-000000000011",
    group: "ページ",
    title: "無題のページ",
    glyph: "📄",
  },
];

const sampleBacklinks: BacklinkEntry[] = [
  {
    item: samplePage("00000000-0000-4000-8000-000000000020", "週次レビュー", "🌿"),
    title: "週次レビュー",
    icon: "🌿",
    path: "議事録 / 2026年",
  },
  {
    item: samplePage("00000000-0000-4000-8000-000000000021", "モバイル編集の受入基準", "📱"),
    title: "モバイル編集の受入基準",
    icon: "📱",
    path: "",
  },
];

const emptyBacklinks: readonly BacklinkEntry[] = [];

function useMentionStorySelect(items: readonly MentionCandidateView[]) {
  const [selectedIndex, setSelectedIndex] = useState(0);
  const handleSelect = (candidate: MentionCandidateView) => {
    const index = items.findIndex((entry) => entry.key === candidate.key);
    if (index >= 0) setSelectedIndex(index);
  };
  return { selectedIndex, handleSelect };
}

function MentionMenuStoryCanvas({
  items,
  totalMatches,
  backlinks = emptyBacklinks,
  uncachedCount = 0,
}: {
  items: readonly MentionCandidateView[];
  totalMatches?: number;
  backlinks?: readonly BacklinkEntry[];
  uncachedCount?: number;
}) {
  const { selectedIndex, handleSelect } = useMentionStorySelect(items);

  return (
    <div className="story-stack">
      <div className={`veylo-editor bn-root ${styles.theme}`}>
        <EditorMentionMenuView
          items={items}
          selectedIndex={items.length ? selectedIndex : undefined}
          totalMatches={totalMatches}
          emptyLabel="一致するページがありません"
          ariaLabel={items.some((item) => item.member) ? "メンション候補" : "ページをメンション"}
          onSelect={handleSelect}
        />
      </div>
      <PageBacklinksSectionView entries={backlinks} uncachedCount={uncachedCount} />
    </div>
  );
}

const meta = {
  title: "Editor/MentionMenu",
  component: MentionMenuStoryCanvas,
  tags: ["autodocs"],
  parameters: {
    docs: {
      description: {
        component:
          "エディタの `@` メンション候補メニュー（メンバーとページ）およびローカル復号済みページから導出するバックリンク表示。",
      },
    },
  },
  decorators: [
    (Story, context) => (
      <div
        className={`veylo-editor bn-root ${styles.theme}`}
        data-color-scheme={context.globals.theme === "dark" ? "dark" : "light"}
      >
        <Story />
      </div>
    ),
  ],
} satisfies Meta<typeof MentionMenuStoryCanvas>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Members: Story = {
  args: {
    items: [
      {
        key: "member:a",
        targetId: "a",
        group: "メンバー",
        title: "山田 太郎",
        member: { userId: "a", displayName: "山田 太郎", role: "owner" },
        subtext: "所有者 · 同名（↑↓ またはタップで選択）",
      },
      {
        key: "member:b",
        targetId: "b",
        group: "メンバー",
        title: "山田 太郎",
        member: { userId: "b", displayName: "山田 太郎", role: "viewer" },
        subtext: "閲覧のみ · 同名（↑↓ またはタップで選択）",
      },
      ...sampleCandidates,
    ],
  },
};

export const Default: Story = {
  args: {
    items: sampleCandidates,
    backlinks: sampleBacklinks,
    uncachedCount: 0,
  },
};

export const WithUncachedBacklinkLimit: Story = {
  args: {
    items: sampleCandidates,
    totalMatches: 120,
    backlinks: sampleBacklinks,
    uncachedCount: 3,
  },
};

export const LongLabels: Story = {
  args: {
    items: longCandidates,
    backlinks: [
      {
        item: samplePage(
          "00000000-0000-4000-8000-000000000030",
          "狭幅画面でもバックリンクの参照元ページ名と親パスが折り返して全文を確認できる長文タイトル",
          "📚",
        ),
        title:
          "狭幅画面でもバックリンクの参照元ページ名と親パスが折り返して全文を確認できる長文タイトル",
        icon: "📚",
        path: "親ドキュメント / 設計仕様 / 詳細セクション",
      },
    ],
    uncachedCount: 1,
  },
};

export const Empty: Story = {
  args: {
    items: [],
    backlinks: [],
    uncachedCount: 2,
  },
};

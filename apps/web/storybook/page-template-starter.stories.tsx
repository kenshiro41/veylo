import type { Meta, StoryObj } from "@storybook/react-vite";
import { type ComponentProps, useState } from "react";
import { fn } from "storybook/test";
import {
  STANDARD_PAGE_TEMPLATES,
  type StandardPageTemplate,
} from "@/application/pages/standard-templates";
import { PageTemplateStarter } from "@/ui/editor/page-template-starter.client";

const longJapaneseTemplates: readonly StandardPageTemplate[] = [
  {
    id: "meeting-notes",
    title: "四半期プロダクト設計レビューおよびセキュリティ監査の定例議事録",
    icon: "📝",
    blocks: STANDARD_PAGE_TEMPLATES[0].blocks,
  },
  {
    id: "spec-doc",
    title: "エンドツーエンド暗号化ワークスペース仕様書",
    icon: "📐",
    blocks: STANDARD_PAGE_TEMPLATES[1].blocks,
  },
];

const frameStyle = {
  maxWidth: 760,
  padding: 16,
} as const;

const selectedNoteStyle = {
  marginTop: 12,
  fontSize: "var(--text-xs)",
  color: "var(--muted)",
} as const;

type StoryArgs = ComponentProps<typeof PageTemplateStarter>;

function useTemplateStarterStory(args: StoryArgs) {
  const [selectedTitle, setSelectedTitle] = useState<string | null>(null);
  const handleSelect = (template: StandardPageTemplate) => {
    setSelectedTitle(template.title);
    args.onSelect(template);
  };
  return { selectedTitle, handleSelect };
}

function Render(args: StoryArgs) {
  const { selectedTitle, handleSelect } = useTemplateStarterStory(args);
  return (
    <div style={frameStyle}>
      <PageTemplateStarter
        templates={args.templates}
        disabled={args.disabled}
        align={args.align}
        onSelect={handleSelect}
      />
      {selectedTitle && <p style={selectedNoteStyle}>選択したテンプレート: {selectedTitle}</p>}
    </div>
  );
}

const meta = {
  title: "Editor/PageTemplateStarter",
  component: PageTemplateStarter,
  tags: ["autodocs"],
  args: {
    templates: STANDARD_PAGE_TEMPLATES,
    disabled: false,
    align: "start",
    onSelect: fn(),
  },
  render: Render,
  parameters: {
    docs: {
      description: {
        component:
          "空ページおよびページ未作成時の画面に表示し、議事録・仕様書・日報・チェックリスト等の標準テンプレートから初期ブロックを挿入する選択 UI。",
      },
    },
  },
} satisfies Meta<typeof PageTemplateStarter>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const CenteredEmptyWorkspace: Story = {
  args: { align: "center" },
};
export const LongJapanese: Story = {
  args: { templates: longJapaneseTemplates },
};
export const Disabled: Story = {
  args: { disabled: true },
};

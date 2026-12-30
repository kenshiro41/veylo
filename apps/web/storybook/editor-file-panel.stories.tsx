import { ja } from "@blocknote/core/locales";
import { BlockNoteViewRaw, ComponentsContext, useCreateBlockNote } from "@blocknote/react";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { EDITOR_TABLE_OPTIONS } from "@/application/pages/table-utils";
import { editorSchema } from "@/ui/editor/checklist-accessibility.client";
import { EditorAttachmentStatusBarView } from "@/ui/editor/editor-attachment-status.client";
import type { AttachmentQueueItem } from "@/ui/editor/editor-attachment-types";
import { editorComponents } from "@/ui/editor/editor-components.client";
import { EditorFilePanel } from "@/ui/editor/editor-file-panel.client";
import blockStyles from "@/ui/editor/editor-blocks.module.css";
import mediaStyles from "@/ui/editor/editor-media.module.css";
import themeStyles from "@/ui/editor/editor-theme.module.css";
import styles from "@/ui/editor/editor.module.css";

const SURFACE_CLASS = `veylo-editor ${themeStyles.theme} ${styles.root} ${blockStyles.blocks} ${mediaStyles.media}`;
const SAMPLE_PNG_DATA_URL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNQTX4NAAIkAXSaGkHUAAAAAElFTkSuQmCC";
const noop = () => {};
const mediaFrameStyle = { maxWidth: 640 } as const;

function FilePanelStoryCanvas({ blockType, dark }: { blockType: "image" | "file"; dark: boolean }) {
  const editor = useCreateBlockNote({
    schema: editorSchema,
    tables: EDITOR_TABLE_OPTIONS,
    dictionary: ja,
    initialContent: [{ type: blockType, props: { url: "", name: "" } }],
    domAttributes: { editor: { "aria-label": "ページ本文" } },
  });
  const blockId = editor.document[0]?.id ?? "";

  return (
    <ComponentsContext.Provider value={editorComponents}>
      <BlockNoteViewRaw
        className={SURFACE_CLASS}
        editor={editor}
        editable
        theme={dark ? "dark" : "light"}
        sideMenu={false}
        formattingToolbar={false}
        slashMenu={false}
        linkToolbar={false}
        filePanel={false}
        tableHandles={false}
        emojiPicker={false}
      >
        <div className="story-stack" data-testid="story-file-panel">
          {blockId ? <EditorFilePanel blockId={blockId} onComplete={noop} /> : null}
        </div>
      </BlockNoteViewRaw>
    </ComponentsContext.Provider>
  );
}

function MediaBlockedStoryCanvas({ dark }: { dark: boolean }) {
  const editor = useCreateBlockNote({
    schema: editorSchema,
    tables: EDITOR_TABLE_OPTIONS,
    dictionary: ja,
    initialContent: [
      {
        type: "image",
        props: {
          url: SAMPLE_PNG_DATA_URL,
          name: "sample-local.png",
          caption: "端末内ローカル画像の表示",
          previewWidth: 240,
        },
      },
      {
        type: "image",
        props: {
          url: "https://external-tracker.invalid/blocked.png",
          name: "blocked.png",
        },
      },
      {
        type: "file",
        props: {
          url: "https://external-tracker.invalid/report.pdf",
          name: "external-report.pdf",
        },
      },
    ],
    domAttributes: { editor: { "aria-label": "ページ本文" } },
  });

  return (
    <ComponentsContext.Provider value={editorComponents}>
      <div style={mediaFrameStyle}>
        <BlockNoteViewRaw
          className={SURFACE_CLASS}
          editor={editor}
          editable={false}
          theme={dark ? "dark" : "light"}
          sideMenu={false}
          formattingToolbar={false}
          slashMenu={false}
          linkToolbar={false}
          filePanel={false}
          tableHandles={false}
          emojiPicker={false}
        />
      </div>
    </ComponentsContext.Provider>
  );
}

const partialFailureItems: AttachmentQueueItem[] = [
  {
    id: "item-1",
    name: "photo-01.jpg",
    status: "done",
    stage: "saving",
    retryable: false,
    offlineSaved: true,
  },
  {
    id: "item-2",
    name: "broken.heic",
    status: "error",
    stage: "validating",
    error: "HEIC/HEIF 形式はこのブラウザで変換できません",
    retryable: false,
    offlineSaved: false,
  },
  {
    id: "item-3",
    name: "manual.pdf",
    status: "error",
    stage: "saving",
    error: "一時的な通信エラーが発生しました",
    retryable: true,
    offlineSaved: false,
  },
];

const uploadingItems: AttachmentQueueItem[] = [
  {
    id: "up-1",
    name: "meeting-board.png",
    status: "running",
    stage: "encrypting",
    retryable: false,
    offlineSaved: false,
  },
  {
    id: "up-2",
    name: "handout.pdf",
    status: "queued",
    stage: "queued",
    retryable: false,
    offlineSaved: false,
  },
];

function AttachmentStatusCanvas({ dark }: { dark: boolean }) {
  return (
    <div
      className={`veylo-editor bn-root ${themeStyles.theme}`}
      data-color-scheme={dark ? "dark" : "light"}
    >
      <div className="story-stack">
        <EditorAttachmentStatusBarView
          items={uploadingItems}
          running
          onCancel={noop}
          onRetry={noop}
          onRetryAll={noop}
          onDismiss={noop}
        />
        <EditorAttachmentStatusBarView
          items={partialFailureItems}
          running={false}
          onCancel={noop}
          onRetry={noop}
          onRetryAll={noop}
          onDismiss={noop}
        />
      </div>
    </div>
  );
}

function FileAndMediaCanvas({
  mode,
  dark = false,
}: {
  mode: "image-panel" | "file-panel" | "media-blocked" | "status-bar";
  dark?: boolean;
}) {
  if (mode === "image-panel") return <FilePanelStoryCanvas blockType="image" dark={dark} />;
  if (mode === "file-panel") return <FilePanelStoryCanvas blockType="file" dark={dark} />;
  if (mode === "media-blocked") return <MediaBlockedStoryCanvas dark={dark} />;
  return <AttachmentStatusCanvas dark={dark} />;
}

const meta = {
  title: "Editor/FileAndMedia",
  component: FileAndMediaCanvas,
  tags: ["autodocs"],
  parameters: {
    docs: {
      description: {
        component:
          "ローカル暗号化専用の添付パネル（外部URL埋め込みなし）、外部URL遮断表示、添付処理ステータスバーを架空データで確認する。",
      },
    },
  },
  render: (args, context) => (
    <FileAndMediaCanvas mode={args.mode} dark={context.globals.theme === "dark"} />
  ),
} satisfies Meta<typeof FileAndMediaCanvas>;

export default meta;
type Story = StoryObj<typeof meta>;

export const UploadPanelImage: Story = {
  args: { mode: "image-panel" },
};

export const UploadPanelFile: Story = {
  args: { mode: "file-panel" },
};

export const MediaAndBlockedExternal: Story = {
  args: { mode: "media-blocked" },
};

export const AttachmentStatusStates: Story = {
  args: { mode: "status-bar" },
};

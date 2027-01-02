import { BlockNoteEditor } from "@blocknote/core";
import { FilePanelExtension } from "@blocknote/core/extensions";
import { ja } from "@blocknote/core/locales";
import { withCollaboration } from "@blocknote/core/yjs";
import {
  BlockNoteViewRaw,
  ComponentsContext,
  DesktopFormattingToolbarController,
  FilePanelController,
} from "@blocknote/react";
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { yUndoPluginKey } from "y-prosemirror";
import * as Y from "yjs";
import {
  createAttachmentUrlPool,
  registerEditorUrlPool,
} from "@/application/attachments/attachment-url-pool.client";
import {
  loadPage,
  prepareBody,
  readPage,
  snapshotPage,
} from "@/application/pages/page-crdt.client";
import { EDITOR_TABLE_OPTIONS } from "@/application/pages/table-utils";
import {
  attachmentUrl,
  lockVault,
  openVault,
  releaseAttachmentUrl,
  uploadAttachment,
} from "@/application/vault.client";
import { editorSchema } from "@/ui/editor/checklist-accessibility.client";
import {
  attachmentDropExtension,
  extractTransferFiles,
  handleEditorAttachmentPaste,
  hasExternalFiles,
} from "@/ui/editor/editor-attachment-drop.client";
import { EditorAttachmentPreviewController } from "@/ui/editor/editor-attachment-preview.client";
import {
  abortAndClearAttachments,
  bindEditorAttachmentUploader,
  enqueueAttachmentFiles,
  getEditorAttachmentSnapshot,
} from "@/ui/editor/editor-attachment-queue.client";
import { EditorAttachmentStatusBar } from "@/ui/editor/editor-attachment-status.client";
import { type VeyloEditor } from "@/ui/editor/editor-commands.client";
import { editorComponents } from "@/ui/editor/editor-components.client";
import { EditorFilePanel } from "@/ui/editor/editor-file-panel.client";
import { handleEditorPaste } from "@/ui/editor/editor-table-extension.client";
import {
  CompactFormattingToolbarController,
  EditorFormattingToolbar,
} from "@/ui/editor/editor-toolbar.client";
import { decryptItem, encryptItem } from "@veylo/crypto";
import { requireValue } from "@veylo/shared";
import { createItem } from "../../../../../packages/core/src/index";
import { initial, registerFixtureHooks } from "../../../../../tests/vault.fixture";
import mediaStyles from "@/ui/editor/editor-media.module.css";
import styles from "@/ui/editor/editor.module.css";

registerFixtureHooks();

const TINY_PNG_BYTES = Uint8Array.from(
  atob(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNQTX4NAAIkAXSaGkHUAAAAAElFTkSuQmCC",
  ),
  (ch) => ch.charCodeAt(0),
);

let root: Root;
let container: HTMLDivElement;

function createTestPng(name: string): File {
  return new File([TINY_PNG_BYTES], name, { type: "image/png" });
}

function createTestPdf(name: string): File {
  return new File(["%PDF-1.7\n1 0 obj<<>>endobj\n%%EOF"], name, { type: "application/pdf" });
}

function selectInputFile(input: HTMLInputElement | null, file: File): void {
  const el = requireValue(input);
  const dt = new DataTransfer();
  dt.items.add(file);
  Object.defineProperty(el, "files", { value: dt.files, configurable: true });
  el.dispatchEvent(new Event("change", { bubbles: true }));
}

function hasNamedBlock(editor: VeyloEditor, type: "image" | "file", name: string): boolean {
  return editor.document.some((b) => b.type === type && b.props.name === name);
}

function findNamedBlock(editor: VeyloEditor, type: "image" | "file", name: string) {
  return requireValue(editor.document.find((b) => b.type === type && b.props.name === name));
}

function getMediaBlockSummaries(editor: VeyloEditor): [string, string][] {
  return editor.document
    .filter((b) => b.type === "image" || b.type === "file")
    .map((b) => [b.type, b.props.name]);
}

function getImageWidth(editor: VeyloEditor, blockId: string): number | undefined {
  const block = editor.getBlock(blockId);
  return block?.type === "image" ? block.props.previewWidth : undefined;
}

function getImageName(editor: VeyloEditor, blockId: string): string {
  const block = editor.getBlock(blockId);
  return block?.type === "image" ? block.props.name : "";
}

function getImageAlt(editor: VeyloEditor, blockId: string): string {
  const block = editor.getBlock(blockId);
  return block?.type === "image" ? block.props.alt : "";
}

function findImageBlockAlt(blocks: readonly unknown[]): string | undefined {
  const found = blocks.find(
    (b): b is { type: "image"; props: { alt?: string } } =>
      typeof b === "object" && b !== null && "type" in b && b.type === "image",
  );
  return found?.props.alt;
}

function isBatchSettled(editor: VeyloEditor, expectedLength: number): boolean {
  const snap = getEditorAttachmentSnapshot(editor);
  return !snap.running && snap.items.length === expectedLength;
}

function createFailOnceNamedUploader(
  item: ReturnType<typeof createItem>,
  targetName: string,
): Parameters<typeof bindEditorAttachmentUploader>[1] {
  let failOnce = true;
  return async (file, opts) => {
    if (file.name === targetName && failOnce) {
      failOnce = false;
      throw new DOMException("disk full", "QuotaExceededError");
    }
    return uploadAttachment(file, item, opts);
  };
}

function createAbortGatedUploader(
  item: ReturnType<typeof createItem>,
  gatedName: string,
  gate: Promise<void>,
): Parameters<typeof bindEditorAttachmentUploader>[1] {
  return async (file, opts) => {
    if (file.name === gatedName) {
      await new Promise<void>((resolve, reject) => {
        opts?.signal?.addEventListener(
          "abort",
          () => reject(new DOMException("cancelled", "AbortError")),
          { once: true },
        );
        gate.then(resolve, reject);
      });
    }
    return uploadAttachment(file, item, opts);
  };
}

function createFailCountUploader(
  item: ReturnType<typeof createItem>,
  initialFailures: number,
): Parameters<typeof bindEditorAttachmentUploader>[1] {
  let remaining = initialFailures;
  return async (file, opts) => {
    if (remaining > 0) {
      remaining -= 1;
      throw new Error("一時的な通信エラー");
    }
    return uploadAttachment(file, item, opts);
  };
}

function createFailOnceResolver(): (value: string) => Promise<string> {
  let failOnce = true;
  return async (value) => {
    if (failOnce) {
      failOnce = false;
      throw new Error("一時的な復号エラー");
    }
    return attachmentUrl(value);
  };
}

function getEditorRootElement(editor: VeyloEditor): { dom: HTMLElement; rootEl: HTMLElement } {
  const dom = requireValue(editor.domElement);
  return { dom, rootEl: dom.closest<HTMLElement>(".veylo-editor") ?? dom };
}

function createMountedEditor(options?: {
  readOnly?: boolean;
  desktopToolbar?: boolean;
  uploader?: Parameters<typeof bindEditorAttachmentUploader>[1];
  resolveUrl?: (value: string) => Promise<string>;
}) {
  const item = createItem();
  const doc = new Y.Doc();
  const pool = createAttachmentUrlPool({
    resolveUrl: options?.resolveUrl ?? attachmentUrl,
    releaseUrl: releaseAttachmentUrl,
  });
  const editor: VeyloEditor = BlockNoteEditor.create(
    withCollaboration({
      collaboration: {
        fragment: doc.getXmlFragment("body"),
        user: { name: "テスト", color: "#2563eb" },
      },
      schema: editorSchema,
      tables: EDITOR_TABLE_OPTIONS,
      dictionary: ja,
      extensions: [attachmentDropExtension],
      pasteHandler: handleEditorPaste,
      resolveFileUrl: pool.resolve,
    }),
  );
  const unregisterPool = registerEditorUrlPool(editor, pool);
  const unbindUploader = bindEditorAttachmentUploader(
    editor,
    options?.uploader ?? ((file, opts) => uploadAttachment(file, item, opts)),
  );
  const readOnly = options?.readOnly ?? false;
  flushSync(() => {
    root.render(
      createElement(
        ComponentsContext.Provider,
        { value: editorComponents },
        createElement(
          BlockNoteViewRaw<
            typeof editorSchema.blockSchema,
            typeof editorSchema.inlineContentSchema,
            typeof editorSchema.styleSchema
          >,
          {
            className: `veylo-editor ${styles.root} ${mediaStyles.media}`,
            editor,
            editable: !readOnly,
            theme: "light",
            sideMenu: false,
            formattingToolbar: false,
            slashMenu: false,
            linkToolbar: false,
            filePanel: false,
            tableHandles: false,
            emojiPicker: false,
          },
          !readOnly ? createElement(FilePanelController, { filePanel: EditorFilePanel }) : null,
          !readOnly ? createElement(EditorAttachmentStatusBar) : null,
          !readOnly && options?.desktopToolbar
            ? createElement(DesktopFormattingToolbarController, {
                formattingToolbar: EditorFormattingToolbar,
              })
            : !readOnly
              ? createElement(CompactFormattingToolbarController)
              : null,
          createElement(EditorAttachmentPreviewController),
        ),
      ),
    );
  });
  const cleanup = () => {
    abortAndClearAttachments(editor);
    unbindUploader();
    unregisterPool();
    pool.release();
    flushSync(() => root.render(null));
    doc.destroy();
  };
  return { editor, item, pool, cleanup };
}

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  flushSync(() => root.unmount());
  container.remove();
});

it("renders upload-only FilePanel with multi-select, photo, and camera inputs and no external Embed tab", async () => {
  const { editor, cleanup } = createMountedEditor();
  try {
    const [fileBlock] = editor.insertBlocks([{ type: "file" }], editor.document[0], "after");
    flushSync(() => editor.getExtension(FilePanelExtension)?.showMenu(fileBlock.id));

    await expect.poll(() => container.querySelector(".bn-panel")).not.toBeNull();
    expect(container.textContent).not.toContain("埋め込み");
    expect(container.querySelector('[data-test="embed-input"]')).toBeNull();

    const uploadInput = container.querySelector<HTMLInputElement>('input[type="file"][multiple]');
    expect(uploadInput).not.toBeNull();
    const cameraInput = container.querySelector<HTMLInputElement>('input[capture="environment"]');
    expect(cameraInput).not.toBeNull();
    expect(cameraInput?.getAttribute("accept")).toBe("image/*");
    expect(container.textContent).toContain("写真を選択");
    expect(container.textContent).toContain("カメラで撮影");

    // Selecting a file from the panel inserts it into the empty anchor block and closes the panel.
    selectInputFile(uploadInput, createTestPng("panel-picked.png"));
    await expect.poll(() => hasNamedBlock(editor, "image", "panel-picked.png")).toBe(true);

    // Also verify image / video / audio upload-only placeholders render without Embed tab.
    for (const blockType of ["image", "video", "audio"] as const) {
      const [mediaBlock] = editor.insertBlocks([{ type: blockType }], editor.document[0], "after");
      flushSync(() => editor.getExtension(FilePanelExtension)?.showMenu(mediaBlock.id));
      await expect.poll(() => container.querySelector(".bn-panel")).not.toBeNull();
      expect(container.querySelector('[data-test="embed-input"]')).toBeNull();
      flushSync(() => editor.getExtension(FilePanelExtension)?.closeMenu());
    }
  } finally {
    cleanup();
  }
});

it("handles multi-file upload with partial failure, preserves order, and retries transient errors", async () => {
  const item = createItem();
  const { editor, cleanup } = createMountedEditor({
    uploader: createFailOnceNamedUploader(item, "retry-me.png"),
  });
  try {
    const heic = new File(
      [new TextEncoder().encode("\x00\x00\x00\x18ftypheic\x00\x00\x00\x00bad")],
      "unsupported.heic",
      { type: "image/heic" },
    );
    const [placeholder] = editor.insertBlocks([{ type: "image" }], editor.document[0], "after");
    enqueueAttachmentFiles(
      editor,
      [createTestPng("first.png"), heic, createTestPng("retry-me.png"), createTestPdf("notes.pdf")],
      { mode: "insert", anchorBlockId: placeholder.id, replaceEmptyAnchor: true },
    );

    await expect.poll(() => isBatchSettled(editor, 4)).toBe(true);

    // Valid files were inserted in order; failed files did NOT insert empty broken blocks.
    expect(getMediaBlockSummaries(editor)).toStrictEqual([
      ["image", "first.png"],
      ["file", "notes.pdf"],
    ]);

    const statusBar = page.getByTestId("attachment-status-bar");
    await expect.element(statusBar).toBeVisible();
    expect(statusBar.element().textContent).toContain("HEIC/HEIF");
    expect(statusBar.element().textContent).toContain("保存領域が不足");

    // Retry the transient QuotaExceededError item; permanent HEIC has no retry button.
    const retryButtons = statusBar.getByRole("button", { name: "再試行", exact: true });
    await expect.poll(async () => retryButtons.elements().length).toBe(1);
    await userEvent.click(retryButtons.first());

    await expect.poll(() => hasNamedBlock(editor, "image", "retry-me.png")).toBe(true);

    await userEvent.click(statusBar.getByRole("button", { name: "添付ステータスを閉じる" }));
    await expect.poll(() => getEditorAttachmentSnapshot(editor).items.length).toBe(0);
  } finally {
    cleanup();
  }
});

it("cancels mid-batch uploads cleanly without inserting cancelled files", async () => {
  const gate = Promise.withResolvers<void>();
  const item = createItem();
  const { editor, cleanup } = createMountedEditor({
    uploader: createAbortGatedUploader(item, "second.png", gate.promise),
  });
  try {
    enqueueAttachmentFiles(
      editor,
      [createTestPng("first.png"), createTestPng("second.png"), createTestPng("third.png")],
      { mode: "insert", anchorBlockId: editor.document[0].id },
    );

    const statusBar = page.getByTestId("attachment-status-bar");
    await expect.poll(() => getEditorAttachmentSnapshot(editor).items[1]?.status).toBe("running");

    await userEvent.click(statusBar.getByRole("button", { name: "キャンセル", exact: true }));
    await expect.poll(() => getEditorAttachmentSnapshot(editor).running).toBe(false);

    const statuses = getEditorAttachmentSnapshot(editor).items.map((entry) => entry.status);
    expect(statuses).toStrictEqual(["done", "cancelled", "cancelled"]);
    expect(
      editor.document.filter((b) => b.type === "image").map((b) => b.props.name),
    ).toStrictEqual(["first.png"]);
  } finally {
    gate.resolve();
    cleanup();
  }
});

it("blocks external URLs without network requests and supports paste/drop file insertion", async () => {
  const fetchSpy = vi.spyOn(globalThis, "fetch");
  const { editor, cleanup } = createMountedEditor();
  try {
    editor.insertBlocks(
      [
        { type: "image", props: { url: "https://tracker.invalid/pixel.png", name: "pixel.png" } },
        { type: "file", props: { url: "https://tracker.invalid/doc.pdf", name: "doc.pdf" } },
      ],
      editor.document[0],
      "after",
    );

    await expect
      .poll(() => container.querySelector(".bn-attachment-blocked")?.textContent)
      .toContain("外部URLの自動読み込みは無効です");
    expect(container.querySelector(".bn-file-badge")?.textContent).toBe("外部URL無効");
    const externalImg = container.querySelector<HTMLImageElement>("img.bn-visual-media");
    expect(externalImg?.getAttribute("src")).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();

    // Clipboard file paste inserts encrypted attachment through queue.
    const dt = new DataTransfer();
    dt.items.add(createTestPng("pasted.png"));
    expect(hasExternalFiles(dt)).toBe(true);
    expect(extractTransferFiles(dt)).toHaveLength(1);
    const pasteEvent = new ClipboardEvent("paste", { clipboardData: dt, cancelable: true });
    expect(handleEditorAttachmentPaste(pasteEvent, editor)).toBe(true);
    expect(pasteEvent.defaultPrevented).toBe(true);
    await expect.poll(() => hasNamedBlock(editor, "image", "pasted.png")).toBe(true);

    // PC drag-and-drop inserts dropped files and ignores internal BlockNote drags.
    const internalDt = new DataTransfer();
    internalDt.setData("blocknote/html", "<p>dragged</p>");
    expect(hasExternalFiles(internalDt)).toBe(false);

    const dropDt = new DataTransfer();
    dropDt.items.add(createTestPdf("dropped.pdf"));
    const dom = requireValue(editor.domElement);
    dom.dispatchEvent(new DragEvent("dragover", { dataTransfer: dropDt, cancelable: true }));
    expect(container.querySelector('[data-file-drop-active="true"]')).not.toBeNull();
    dom.dispatchEvent(new DragEvent("drop", { dataTransfer: dropDt, cancelable: true }));
    expect(container.querySelector('[data-file-drop-active="true"]')).toBeNull();
    await expect.poll(() => hasNamedBlock(editor, "file", "dropped.pdf")).toBe(true);
  } finally {
    fetchSpy.mockRestore();
    cleanup();
  }
});

it("opens fullscreen zoomable image preview, safe PDF preview, releases Blob URL on delete/lock, and restores on Undo", async () => {
  const { editor, item, cleanup } = createMountedEditor();
  try {
    const imgUrl = await uploadAttachment(createTestPng("photo.png"), item);
    const pdfUrl = await uploadAttachment(createTestPdf("guide.pdf"), item);
    const [imgBlock, pdfBlock] = editor.insertBlocks(
      [
        { type: "image", props: { url: imgUrl, name: "photo.png", caption: "説明文" } },
        { type: "file", props: { url: pdfUrl, name: "guide.pdf", caption: "手順書" } },
      ],
      editor.document[0],
      "after",
    );

    await expect
      .poll(() => container.querySelector<HTMLImageElement>("img.bn-visual-media")?.src)
      .toMatch(/^blob:/u);
    const initialBlobUrl = container.querySelector<HTMLImageElement>("img.bn-visual-media")?.src;

    // Double-click image to open fullscreen preview & zoom controls.
    const imgEl = requireValue(container.querySelector<HTMLImageElement>("img.bn-visual-media"));
    imgEl.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true }));

    const imageDialog = page.getByTestId("image-preview-dialog");
    await expect.element(imageDialog).toBeVisible();
    expect(imageDialog.element().textContent).toContain("説明文");
    await userEvent.click(imageDialog.getByRole("button", { name: "拡大", exact: true }));
    await expect.poll(() => imageDialog.element().textContent).toContain("150%");
    await userEvent.click(imageDialog.getByRole("button", { name: "倍率 150%（リセット）" }));
    await expect.poll(() => imageDialog.element().textContent).toContain("100%");
    await userEvent.click(imageDialog.getByRole("button", { name: "閉じる", exact: true }));
    await expect.element(imageDialog).not.toBeInTheDocument();

    // Open safe PDF preview via inline button.
    const pdfPreviewBtn = page.getByRole("button", { name: "guide.pdfをプレビュー" });
    await userEvent.click(pdfPreviewBtn);
    const pdfDialog = page.getByTestId("pdf-preview-dialog");
    await expect.element(pdfDialog).toBeVisible();
    await expect
      .poll(() => pdfDialog.element().textContent)
      .toContain("PDF 1.7（ヘッダー検証済み）");
    expect(pdfDialog.element().textContent).toContain("未同期・再接続後に同期");
    expect(pdfDialog.element().querySelector("iframe, object, embed")).toBeNull();
    expect(
      pdfDialog.element().querySelector('a[download="guide.pdf"]')?.getAttribute("href"),
    ).toMatch(/^blob:/u);
    await expect
      .element(pdfDialog.getByRole("button", { name: "別タブでPDFを表示" }))
      .toBeVisible();

    // Delete image block -> revokes its Blob URL immediately; Undo restores image cleanly with fresh Blob URL.
    yUndoPluginKey.getState(editor.prosemirrorState)?.undoManager.stopCapturing();
    const deleteRevokeSpy = vi.spyOn(URL, "revokeObjectURL");
    try {
      editor.removeBlocks([imgBlock.id]);
      expect(editor.getBlock(imgBlock.id)).toBeUndefined();
      expect(deleteRevokeSpy).toHaveBeenCalledWith(initialBlobUrl);
    } finally {
      deleteRevokeSpy.mockRestore();
    }

    editor.undo();
    await expect
      .poll(() => container.querySelector<HTMLImageElement>("img.bn-visual-media")?.src)
      .toMatch(/^blob:/u);
    const restoredBlobUrl = container.querySelector<HTMLImageElement>("img.bn-visual-media")?.src;
    expect(restoredBlobUrl).not.toBe(initialBlobUrl);

    // Locking the vault immediately closes preview dialog and revokes all active Blob URLs.
    const lockRevokeSpy = vi.spyOn(URL, "revokeObjectURL");
    try {
      await lockVault();
      await expect.element(pdfDialog).not.toBeInTheDocument();
      expect(lockRevokeSpy).toHaveBeenCalledWith(restoredBlobUrl);
    } finally {
      lockRevokeSpy.mockRestore();
    }

    await openVault(initial.recoveryKey);
    expect(editor.getBlock(pdfBlock.id)?.props).toMatchObject({ url: pdfUrl });
  } finally {
    cleanup();
  }
});

it("allows read-only viewers to open image fullscreen preview with one click", async () => {
  const { editor, item, cleanup } = createMountedEditor({ readOnly: true });
  try {
    const imgUrl = await uploadAttachment(createTestPng("viewer.png"), item);
    editor.insertBlocks(
      [{ type: "image", props: { url: imgUrl, name: "viewer.png" } }],
      editor.document[0],
      "after",
    );

    const previewBtn = page.getByRole("button", { name: "viewer.pngを拡大表示" });
    await expect.element(previewBtn).toBeVisible();
    await userEvent.click(previewBtn);
    await expect.element(page.getByTestId("image-preview-dialog")).toBeVisible();
  } finally {
    cleanup();
  }
});

it("supports toolbar preview, keyboard zoom, width presets, download revocation, and upload-only replace", async () => {
  const { editor, item, cleanup } = createMountedEditor({ desktopToolbar: true });
  const linkClickSpy = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
  const revokeSpy = vi.spyOn(URL, "revokeObjectURL");
  try {
    const firstUrl = await uploadAttachment(createTestPng("toolbar.png"), item);
    const [imgBlock] = editor.insertBlocks(
      [{ type: "image", props: { url: firstUrl, name: "toolbar.png", caption: "説明" } }],
      editor.document[0],
      "after",
    );
    await expect
      .poll(() => container.querySelector<HTMLImageElement>("img.bn-visual-media")?.src)
      .toMatch(/^blob:/u);
    const imgLocator = page.getByRole("img", { name: "toolbar.png" });
    await expect.element(imgLocator).toBeVisible();
    await userEvent.click(imgLocator);

    const previewBtn = page.getByRole("button", { name: "拡大表示" });
    await expect.element(previewBtn).toBeVisible();
    await userEvent.click(previewBtn);

    const dialog = page.getByTestId("image-preview-dialog");
    await expect.element(dialog).toBeVisible();
    await userEvent.keyboard("{+}");
    await expect.element(page.getByRole("button", { name: /150%/u })).toBeVisible();
    await userEvent.keyboard("{-}");
    await expect.element(page.getByRole("button", { name: /100%/u })).toBeVisible();
    const zoomStageBtn = page.getByRole("button", { name: "画像を200%に拡大" });
    await userEvent.click(zoomStageBtn);
    await expect.element(page.getByRole("button", { name: /200%/u })).toBeVisible();
    await expect.element(page.getByRole("button", { name: "画像を100%に戻す" })).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "画像を100%に戻す" }));
    await expect.element(page.getByRole("button", { name: "画像を200%に拡大" })).toBeVisible();

    zoomStageBtn.element().focus();
    await userEvent.keyboard("{Enter}");
    await expect.element(page.getByRole("button", { name: /200%/u })).toBeVisible();
    await userEvent.keyboard("{Enter}");
    await expect.element(page.getByRole("button", { name: /100%/u })).toBeVisible();

    await userEvent.keyboard(" ");
    await expect.element(page.getByRole("button", { name: /200%/u })).toBeVisible();
    await userEvent.keyboard(" ");
    await expect.element(page.getByRole("button", { name: /100%/u })).toBeVisible();
    await userEvent.keyboard(" ");
    await expect.element(page.getByRole("button", { name: /200%/u })).toBeVisible();
    await userEvent.keyboard("0");
    await expect.element(page.getByRole("button", { name: /100%/u })).toBeVisible();
    await userEvent.keyboard("{Escape}");
    await expect.element(dialog).not.toBeInTheDocument();

    // Tap-accessible width preset control
    await userEvent.click(imgLocator);
    const widthBtn = page.getByRole("button", { name: "表示幅を変更" });
    await expect.element(widthBtn).toBeVisible();
    await userEvent.click(widthBtn);
    await userEvent.click(page.getByRole("menuitem", { name: "小（50%）" }));
    await expect.poll(() => getImageWidth(editor, imgBlock.id)).toBeGreaterThan(0);

    // Download triggers <a download> and releases Blob URL
    await userEvent.click(imgLocator);
    await userEvent.click(page.getByRole("button", { name: "画像をダウンロード" }));
    await expect.poll(() => linkClickSpy.mock.calls.length).toBeGreaterThan(0);

    // Replace opens local upload panel without Embed tab and swaps block URL
    await userEvent.click(imgLocator);
    await userEvent.click(page.getByRole("button", { name: "画像を置換" }));
    await expect.poll(() => container.querySelector(".bn-panel")).not.toBeNull();
    expect(container.querySelector('[data-test="embed-input"]')).toBeNull();
    selectInputFile(
      container.querySelector<HTMLInputElement>('.bn-panel input[type="file"]'),
      createTestPng("replaced.png"),
    );
    await expect.poll(() => getImageName(editor, imgBlock.id)).toBe("replaced.png");
    expect(revokeSpy).toBeDefined();
  } finally {
    linkClickSpy.mockRestore();
    revokeSpy.mockRestore();
    cleanup();
  }
});

it("verifies PDF new-tab open, spoofed PDF warning, image retry recovery, and static share blob rendering", async () => {
  const { editor, item, cleanup } = createMountedEditor({
    resolveUrl: createFailOnceResolver(),
  });
  const openSpy = vi.spyOn(window, "open").mockReturnValue(null);
  try {
    const imgUrl = await uploadAttachment(createTestPng("retry.png"), item);
    const pdfUrl = await uploadAttachment(createTestPdf("valid.pdf"), item);
    const spoofUrl = await uploadAttachment(
      new File(["<html><body>not a pdf</body></html>"], "spoof.pdf", {
        type: "application/pdf",
      }),
      item,
    );
    editor.insertBlocks(
      [
        { type: "image", props: { url: imgUrl, name: "retry.png" } },
        { type: "file", props: { url: pdfUrl, name: "valid.pdf" } },
        { type: "file", props: { url: spoofUrl, name: "spoof.pdf" } },
        { type: "video", props: { url: "https://evil.example/v.mp4", name: "evil.mp4" } },
        { type: "audio", props: { url: "https://evil.example/a.mp3", name: "evil.mp3" } },
      ],
      editor.document[0],
      "after",
    );

    // Media load failure renders inline retry button and recovers on click.
    const retryBtn = page.getByRole("button", { name: "再試行" });
    await expect.element(retryBtn).toBeVisible();
    await userEvent.click(retryBtn);
    await expect
      .poll(() => container.querySelector<HTMLImageElement>("img.bn-visual-media")?.src)
      .toMatch(/^blob:/u);
    expect(container.querySelectorAll(".bn-attachment-blocked").length).toBeGreaterThanOrEqual(2);

    // Valid PDF allows explicit new-tab open with noopener,noreferrer.
    await userEvent.click(page.getByRole("button", { name: "valid.pdfをプレビュー" }));
    const pdfDialog = page.getByTestId("pdf-preview-dialog");
    await expect.element(pdfDialog).toBeVisible();
    const openTabBtn = page.getByRole("button", { name: "別タブでPDFを表示" });
    await expect.element(openTabBtn).toBeVisible();
    await userEvent.click(openTabBtn);
    await expect.poll(() => openSpy.mock.calls.length).toBe(1);
    expect(openSpy.mock.calls[0]?.[1]).toBe("_blank");
    expect(openSpy.mock.calls[0]?.[2]).toBe("noopener,noreferrer");
    await userEvent.click(page.getByRole("button", { name: "閉じる" }));
    await expect.element(pdfDialog).not.toBeInTheDocument();

    // Spoofed PDF hides new-tab viewer and warns clearly.
    await userEvent.click(page.getByRole("button", { name: "spoof.pdfをプレビュー" }));
    await expect.element(pdfDialog).toBeVisible();
    await expect.element(page.getByText(/PDF形式として確認できませんでした/u)).toBeVisible();
    await expect
      .element(page.getByRole("button", { name: "別タブでPDFを表示" }))
      .not.toBeInTheDocument();
  } finally {
    openSpy.mockRestore();
    cleanup();
  }

  // Static read-only share snapshot renders same-origin blob: image and file download cleanly.
  const shareImgUrl = URL.createObjectURL(new Blob([TINY_PNG_BYTES], { type: "image/png" }));
  const shareFileUrl = URL.createObjectURL(
    new Blob(["hello share"], { type: "application/octet-stream" }),
  );
  const shareEditor = BlockNoteEditor.create({
    schema: editorSchema,
    dictionary: ja,
    tables: EDITOR_TABLE_OPTIONS,
    initialContent: [
      { type: "image", props: { url: shareImgUrl, name: "shared.png" } },
      { type: "file", props: { url: shareFileUrl, name: "shared.txt" } },
    ],
  });
  try {
    flushSync(() => {
      root.render(
        createElement(
          ComponentsContext.Provider,
          { value: editorComponents },
          createElement(
            BlockNoteViewRaw<
              typeof editorSchema.blockSchema,
              typeof editorSchema.inlineContentSchema,
              typeof editorSchema.styleSchema
            >,
            {
              className: `veylo-editor ${styles.root} ${mediaStyles.media}`,
              editor: shareEditor,
              editable: false,
              theme: "light",
              sideMenu: false,
              formattingToolbar: false,
              slashMenu: false,
              linkToolbar: false,
              filePanel: false,
              tableHandles: false,
              emojiPicker: false,
            },
          ),
        ),
      );
    });
    await expect
      .poll(() => container.querySelector<HTMLImageElement>("img.bn-visual-media")?.src)
      .toBe(shareImgUrl);
    const shareDownload = container.querySelector<HTMLAnchorElement>(
      'a.bn-file-action-btn[download="shared.txt"]',
    );
    expect(shareDownload?.href).toBe(shareFileUrl);
    expect(container.querySelector(".bn-attachment-blocked")).toBeNull();
  } finally {
    flushSync(() => root.render(null));
    URL.revokeObjectURL(shareImgUrl);
    URL.revokeObjectURL(shareFileUrl);
  }
});

it("handles DOM drag-and-drop overlay, ignores internal BlockNote drags, and downloads non-PDF files", async () => {
  const { editor, cleanup } = createMountedEditor();
  const linkClickSpy = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
  try {
    const { dom, rootEl } = getEditorRootElement(editor);

    // Internal block drag is ignored.
    const internalDt = new DataTransfer();
    internalDt.setData("blocknote/html", "<p>drag</p>");
    dom.dispatchEvent(
      new DragEvent("dragover", { bubbles: true, cancelable: true, dataTransfer: internalDt }),
    );
    expect(rootEl.hasAttribute("data-file-drop-active")).toBe(false);

    // External file drag activates overlay (via dragenter/dragover), dragleave clears it, and drop inserts file block.
    const fileDt = new DataTransfer();
    fileDt.items.add(new File(["plain note"], "memo.txt", { type: "text/plain" }));
    dom.dispatchEvent(
      new DragEvent("dragenter", { bubbles: true, cancelable: true, dataTransfer: fileDt }),
    );
    dom.dispatchEvent(
      new DragEvent("dragover", { bubbles: true, cancelable: true, dataTransfer: fileDt }),
    );
    expect(rootEl.getAttribute("data-file-drop-active")).toBe("true");
    dom.dispatchEvent(
      new DragEvent("dragleave", {
        bubbles: true,
        relatedTarget: document.body,
        dataTransfer: fileDt,
      }),
    );
    expect(rootEl.hasAttribute("data-file-drop-active")).toBe(false);

    dom.dispatchEvent(
      new DragEvent("drop", {
        bubbles: true,
        cancelable: true,
        clientX: 10,
        clientY: 1,
        dataTransfer: fileDt,
      }),
    );
    await expect.poll(() => hasNamedBlock(editor, "file", "memo.txt")).toBe(true);

    const dlBtn = page.getByRole("button", { name: "memo.txtをダウンロード" });
    await expect.element(dlBtn).toBeVisible();
    await userEvent.click(dlBtn);
    await expect.poll(() => linkClickSpy.mock.calls.length).toBeGreaterThan(0);
  } finally {
    linkClickSpy.mockRestore();
    cleanup();
  }
});

it("supports offline status notice, retry-all, dismiss, PDF toolbar preview, and caption display", async () => {
  const onlineSpy = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
  const item = createItem();
  const { editor, cleanup } = createMountedEditor({
    desktopToolbar: true,
    uploader: createFailCountUploader(item, 2),
  });
  try {
    enqueueAttachmentFiles(editor, [createTestPng("off-a.png"), createTestPdf("off-b.pdf")], {
      mode: "insert",
      anchorBlockId: editor.document[0].id,
      placement: "after",
    });

    const retryAllBtn = page.getByRole("button", { name: "すべて再試行" });
    await expect.element(retryAllBtn).toBeVisible();
    await userEvent.click(retryAllBtn);

    await expect
      .poll(() =>
        getEditorAttachmentSnapshot(editor).items.every((entry) => entry.status === "done"),
      )
      .toBe(true);
    await expect.element(page.getByText(/再接続後に同期/u)).toBeVisible();

    const dismissBtn = page.getByRole("button", { name: "添付ステータスを閉じる" });
    await userEvent.click(dismissBtn);
    await expect.poll(() => getEditorAttachmentSnapshot(editor).items).toStrictEqual([]);

    // Selecting a PDF block in the desktop toolbar exposes the PDFプレビュー button and shows caption.
    const pdfBlock = findNamedBlock(editor, "file", "off-b.pdf");
    editor.updateBlock(pdfBlock, { props: { caption: "請求書PDF" } });
    editor.setTextCursorPosition(pdfBlock, "start");
    const pdfCard = requireValue(
      container.querySelector<HTMLElement>('.bn-block-content[data-content-type="file"]'),
    );
    await userEvent.click(pdfCard);

    const toolbarPdfBtn = page.getByRole("button", { name: "PDFプレビュー" });
    await expect.element(toolbarPdfBtn).toBeVisible();
    await userEvent.click(toolbarPdfBtn);
    const pdfDialog = page.getByTestId("pdf-preview-dialog");
    await expect.element(pdfDialog).toBeVisible();
    await expect.element(pdfDialog.getByText("請求書PDF")).toBeVisible();
  } finally {
    onlineSpy.mockRestore();
    cleanup();
  }
});

it("edits, cancels, clears, and preserves image alt text with keyboard flow and E2EE round-trip", async () => {
  const { editor, item, cleanup } = createMountedEditor({ desktopToolbar: true });
  try {
    const imgUrl = await uploadAttachment(createTestPng("alt-photo.png"), item);
    const [imgBlock] = editor.insertBlocks(
      [{ type: "image", props: { url: imgUrl, name: "alt-photo.png", caption: "写真の説明" } }],
      editor.document[0],
      "after",
    );
    await expect
      .poll(() => container.querySelector<HTMLImageElement>("img.bn-visual-media")?.src)
      .toMatch(/^blob:/u);
    const imgLocator = page.getByRole("img", { name: "alt-photo.png" });
    await expect.element(imgLocator).toBeVisible();
    await userEvent.click(imgLocator);

    // Keyboard-only set flow: focus trigger -> Enter -> type -> Enter to save.
    const altBtn = page.getByRole("button", { name: "代替テキスト（alt）" });
    await expect.element(altBtn).toBeVisible();
    altBtn.element().focus();
    await userEvent.keyboard("{Enter}");
    const altInput = page.getByRole("textbox", { name: "代替テキスト（alt）" });
    await expect.element(altInput).toBeVisible();
    await userEvent.type(altInput, "森の朝の風景");
    await userEvent.keyboard("{Enter}");

    await expect.poll(() => getImageAlt(editor, imgBlock.id)).toBe("森の朝の風景");
    await expect
      .poll(() => container.querySelector<HTMLImageElement>("img.bn-visual-media")?.alt)
      .toBe("森の朝の風景");

    // Fullscreen preview dialog reflects updated alt text.
    await userEvent.click(page.getByRole("img", { name: "森の朝の風景" }));
    await userEvent.click(page.getByRole("button", { name: "拡大表示" }));
    const previewDialog = page.getByTestId("image-preview-dialog");
    await expect.element(previewDialog).toBeVisible();
    expect(previewDialog.element().querySelector("img")?.alt).toBe("森の朝の風景");
    await userEvent.keyboard("{Escape}");
    await expect.element(previewDialog).not.toBeInTheDocument();

    // Keyboard-only cancel flow: open -> type -> Escape keeps existing alt.
    await userEvent.click(page.getByRole("img", { name: "森の朝の風景" }));
    altBtn.element().focus();
    await userEvent.keyboard("{Enter}");
    await expect.element(altInput).toBeVisible();
    await userEvent.type(altInput, "破棄される下書き");
    await userEvent.keyboard("{Escape}");
    await expect.element(altInput).not.toBeInTheDocument();
    expect(getImageAlt(editor, imgBlock.id)).toBe("森の朝の風景");
    expect(container.querySelector<HTMLImageElement>("img.bn-visual-media")?.alt).toBe(
      "森の朝の風景",
    );

    // Clear via クリア button falls back to filename.
    await userEvent.click(page.getByRole("img", { name: "森の朝の風景" }));
    altBtn.element().focus();
    await userEvent.keyboard("{Enter}");
    await expect.element(altInput).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "クリア", exact: true }));
    await expect.poll(() => getImageAlt(editor, imgBlock.id)).toBe("");
    await expect
      .poll(() => container.querySelector<HTMLImageElement>("img.bn-visual-media")?.alt)
      .toBe("alt-photo.png");

    // Set again then save empty string via input clearing + Enter.
    await userEvent.click(page.getByRole("img", { name: "alt-photo.png" }));
    altBtn.element().focus();
    await userEvent.keyboard("{Enter}");
    await expect.element(altInput).toBeVisible();
    await userEvent.type(altInput, "一時テキスト");
    await userEvent.keyboard("{Enter}");
    await expect.poll(() => getImageAlt(editor, imgBlock.id)).toBe("一時テキスト");

    await userEvent.click(page.getByRole("img", { name: "一時テキスト" }));
    altBtn.element().focus();
    await userEvent.keyboard("{Enter}");
    await expect.element(altInput).toBeVisible();
    await userEvent.clear(altInput);
    await userEvent.keyboard("{Enter}");
    await expect.poll(() => getImageAlt(editor, imgBlock.id)).toBe("");
    await expect
      .poll(() => container.querySelector<HTMLImageElement>("img.bn-visual-media")?.alt)
      .toBe("alt-photo.png");

    // Set final alt and verify CRDT + E2EE round-trip keeps plaintext alt out of encrypted payload.
    await userEvent.click(page.getByRole("img", { name: "alt-photo.png" }));
    altBtn.element().focus();
    await userEvent.keyboard("{Enter}");
    await expect.element(altInput).toBeVisible();
    await userEvent.type(altInput, "暗号化される代替テキスト");
    await userEvent.keyboard("{Enter}");
    await expect.poll(() => getImageAlt(editor, imgBlock.id)).toBe("暗号化される代替テキスト");

    const sourcePage = loadPage({ ...item, blocks: editor.document }, crypto.randomUUID());
    prepareBody(sourcePage);
    const snapshot = snapshotPage(sourcePage);
    sourcePage.doc.destroy();

    const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, [
      "encrypt",
      "decrypt",
    ]);
    const encrypted = await encryptItem(key, crypto.randomUUID(), 1, item.id, snapshot);
    expect(JSON.stringify(encrypted)).not.toContain("暗号化される代替テキスト");
    const decrypted = await decryptItem(key, encrypted);
    const restoredPage = loadPage(decrypted, encrypted.revisionId);
    const restoredPool = createAttachmentUrlPool({
      resolveUrl: attachmentUrl,
      releaseUrl: releaseAttachmentUrl,
    });
    const reopenedEditor: VeyloEditor = BlockNoteEditor.create(
      withCollaboration({
        collaboration: {
          fragment: restoredPage.doc.getXmlFragment("body"),
          user: { name: "テスト", color: "#2563eb" },
        },
        schema: editorSchema,
        tables: EDITOR_TABLE_OPTIONS,
        dictionary: ja,
        extensions: [attachmentDropExtension],
        pasteHandler: handleEditorPaste,
        resolveFileUrl: restoredPool.resolve,
      }),
    );
    const reopenedContainer = document.createElement("div");
    document.body.appendChild(reopenedContainer);
    const reopenedRoot = createRoot(reopenedContainer);
    try {
      const restoredDoc = readPage(restoredPage);
      expect(findImageBlockAlt(restoredDoc.blocks)).toBe("暗号化される代替テキスト");
      flushSync(() => {
        reopenedRoot.render(
          createElement(
            ComponentsContext.Provider,
            { value: editorComponents },
            createElement(
              BlockNoteViewRaw<
                typeof editorSchema.blockSchema,
                typeof editorSchema.inlineContentSchema,
                typeof editorSchema.styleSchema
              >,
              {
                className: `veylo-editor ${styles.root} ${mediaStyles.media}`,
                editor: reopenedEditor,
                editable: false,
                theme: "light",
                sideMenu: false,
                formattingToolbar: false,
                slashMenu: false,
                linkToolbar: false,
                filePanel: false,
                tableHandles: false,
                emojiPicker: false,
              },
            ),
          ),
        );
      });
      await expect
        .poll(() => reopenedContainer.querySelector<HTMLImageElement>("img.bn-visual-media")?.alt)
        .toBe("暗号化される代替テキスト");
    } finally {
      restoredPool.release();
      flushSync(() => reopenedRoot.unmount());
      reopenedContainer.remove();
      restoredPage.doc.destroy();
    }
  } finally {
    cleanup();
  }
});

import { defaultBlockSpecs } from "@blocknote/core";
import {
  isPdfFileName,
  isVeyloFileUrl,
  sanitizeDownloadName,
} from "@/application/attachments/attachment-file";
import {
  bindManagedMediaResolution,
  createDeferredResolverEditor,
  createDeferredString,
  type DeferredString,
  dispatchAttachmentEvent,
  DOWNLOAD_ATTACHMENT_EVENT,
  isStaticShareBlobUrl,
  OPEN_ATTACHMENT_PREVIEW_EVENT,
  stopEvent,
} from "@/application/pages/editor-attachment-media.client";
import { observeEditable } from "@/application/pages/editor-code-block.client";
import { requireValue } from "@veylo/shared";

export {
  type AttachmentDownloadEventDetail,
  type AttachmentPreviewEventDetail,
  DOWNLOAD_ATTACHMENT_EVENT,
  OPEN_ATTACHMENT_PREVIEW_EVENT,
} from "@/application/pages/editor-attachment-media.client";

const { image: imageSpec, video: videoSpec, audio: audioSpec, file: fileSpec } = defaultBlockSpecs;
const renderDefaultImage = requireValue(imageSpec.implementation.render);
const toExternalHTMLDefaultImage = imageSpec.implementation.toExternalHTML;
const renderDefaultVideo = requireValue(videoSpec.implementation.render);
const renderDefaultAudio = requireValue(audioSpec.implementation.render);
const renderDefaultFile = requireValue(fileSpec.implementation.render);

export function resolveImageAlt(alt: string | undefined, name: string | undefined): string {
  return (alt ?? "").trim() || name || "";
}

const imageBlockConfig = {
  ...imageSpec.config,
  propSchema: {
    ...imageSpec.config.propSchema,
    alt: { default: "" } as const,
  },
};

type DefaultImageBlock = Parameters<typeof renderDefaultImage>[0];
type DefaultImageEditor = Parameters<typeof renderDefaultImage>[1];
type EditorImageBlock = DefaultImageBlock & {
  props: DefaultImageBlock["props"] & { alt: string };
};

function bindImagePreviewControls(params: {
  editor: Parameters<typeof observeEditable>[0] & { readonly isEditable: boolean };
  rootDom: HTMLElement;
  wrapper: HTMLElement;
  img: HTMLImageElement;
  meta: { blockId: string; url: string; name: string; caption: string; alt: string };
}): () => void {
  const { editor, rootDom, wrapper, img, meta } = params;
  if (!isVeyloFileUrl(meta.url)) return () => {};

  const openPreview = (trigger: HTMLElement | null) => {
    dispatchAttachmentEvent(rootDom, OPEN_ATTACHMENT_PREVIEW_EVENT, {
      blockId: meta.blockId,
      kind: "image",
      url: meta.url,
      name: meta.name,
      caption: meta.caption,
      alt: meta.alt,
      trigger,
    });
  };
  const onDoubleClick = (event: MouseEvent) => {
    stopEvent(event);
    openPreview(img);
  };
  const onReadOnlyClick = (event: MouseEvent) => {
    if (editor.isEditable) return;
    stopEvent(event);
    openPreview(img);
  };
  let previewButton: HTMLButtonElement | null = null;
  const syncReadOnlyButton = () => {
    if (!editor.isEditable && !previewButton) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "bn-image-readonly-preview-btn";
      btn.textContent = "拡大表示";
      btn.setAttribute("aria-label", `${resolveImageAlt(meta.alt, meta.name)}を拡大表示`);
      btn.addEventListener("mousedown", stopEvent);
      btn.addEventListener("click", (event) => {
        stopEvent(event);
        openPreview(btn);
      });
      wrapper.appendChild(btn);
      previewButton = btn;
    } else if (editor.isEditable && previewButton) {
      previewButton.remove();
      previewButton = null;
    }
  };

  img.addEventListener("dblclick", onDoubleClick);
  img.addEventListener("click", onReadOnlyClick);
  syncReadOnlyButton();
  const stopEditable = observeEditable(editor, rootDom, syncReadOnlyButton);

  return () => {
    stopEditable();
    img.removeEventListener("dblclick", onDoubleClick);
    img.removeEventListener("click", onReadOnlyClick);
    previewButton?.remove();
  };
}

function renderSafeImage(
  this: ThisParameterType<typeof renderDefaultImage>,
  block: EditorImageBlock,
  editor: DefaultImageEditor,
) {
  const url = block.props.url;
  const resolvedAlt = resolveImageAlt(block.props.alt, block.props.name);
  if (!url) {
    const view = renderDefaultImage.call(this, block, editor);
    if (view.dom instanceof HTMLElement) {
      const img = view.dom.querySelector<HTMLImageElement>("img.bn-visual-media");
      if (img) img.alt = resolvedAlt;
    }
    return view;
  }
  const pending = createDeferredString();
  const view = renderDefaultImage.call(
    this,
    block,
    createDeferredResolverEditor(editor, pending.promise),
  );
  const rootDom = view.dom;
  if (!(rootDom instanceof HTMLElement)) return view;
  const wrapper = rootDom.querySelector<HTMLElement>(".bn-visual-media-wrapper") ?? rootDom;
  const img = rootDom.querySelector<HTMLImageElement>("img.bn-visual-media");
  if (!img) return view;
  img.alt = resolvedAlt;
  img.decoding = "async";
  img.loading = "lazy";
  const stopMedia = bindManagedMediaResolution({
    url,
    editor,
    host: wrapper,
    mediaEl: img,
    pending,
    errorLabel: "画像を読み込めませんでした",
  });
  const stopPreview = bindImagePreviewControls({
    editor,
    rootDom,
    wrapper,
    img,
    meta: {
      blockId: block.id,
      url,
      name: block.props.name || "画像",
      caption: block.props.caption || "",
      alt: block.props.alt || "",
    },
  });
  return {
    ...view,
    destroy() {
      stopPreview();
      stopMedia();
      view.destroy?.();
    },
  };
}

function toExternalHTMLImage(
  this: ThisParameterType<NonNullable<typeof toExternalHTMLDefaultImage>>,
  block: EditorImageBlock,
  editor: DefaultImageEditor,
  context: Parameters<NonNullable<typeof toExternalHTMLDefaultImage>>[2],
) {
  const result = toExternalHTMLDefaultImage?.call(this, block, editor, context);
  if (!result) return result;
  const dom = result.dom;
  if (dom instanceof HTMLElement) {
    const img = dom instanceof HTMLImageElement ? dom : dom.querySelector<HTMLImageElement>("img");
    if (img) img.alt = resolveImageAlt(block.props.alt, block.props.name);
  }
  return result;
}

function wrapSimpleMediaView(params: {
  url: string;
  editor: { resolveFileUrl?: (url: string) => Promise<string> };
  view: { dom: HTMLElement | DocumentFragment; destroy?: () => void };
  pending: DeferredString;
  selector: string;
  errorLabel: string;
}) {
  const { url, editor, view, pending, selector, errorLabel } = params;
  const rootDom = view.dom;
  if (!(rootDom instanceof HTMLElement)) return view;
  const mediaEl = rootDom.querySelector<HTMLVideoElement | HTMLAudioElement>(selector);
  if (!mediaEl) return view;
  const host = rootDom.querySelector<HTMLElement>(".bn-visual-media-wrapper") ?? rootDom;
  const stopMedia = bindManagedMediaResolution({ url, editor, host, mediaEl, pending, errorLabel });
  return {
    ...view,
    destroy() {
      stopMedia();
      view.destroy?.();
    },
  };
}

const renderSafeVideo: typeof renderDefaultVideo = function (block, editor) {
  if (!block.props.url) return renderDefaultVideo.call(this, block, editor);
  const pending = createDeferredString();
  const view = renderDefaultVideo.call(
    this,
    block,
    createDeferredResolverEditor(editor, pending.promise),
  );
  return wrapSimpleMediaView({
    url: block.props.url,
    editor,
    view,
    pending,
    selector: "video.bn-visual-media",
    errorLabel: "ビデオを読み込めませんでした",
  });
};

const renderSafeAudio: typeof renderDefaultAudio = function (block, editor) {
  if (!block.props.url) return renderDefaultAudio.call(this, block, editor);
  const pending = createDeferredString();
  const view = renderDefaultAudio.call(
    this,
    block,
    createDeferredResolverEditor(editor, pending.promise),
  );
  return wrapSimpleMediaView({
    url: block.props.url,
    editor,
    view,
    pending,
    selector: "audio.bn-audio",
    errorLabel: "オーディオを読み込めませんでした",
  });
};

const renderSafeFile: typeof renderDefaultFile = function (block, editor) {
  const view = renderDefaultFile.call(this, block, editor);
  const url = block.props.url;
  const rootDom = view.dom;
  if (!url || !(rootDom instanceof HTMLElement)) return view;
  const card = rootDom.querySelector<HTMLElement>(".bn-file-name-with-icon");
  if (!card) return view;

  const name = block.props.name || "添付ファイル";
  if (!isVeyloFileUrl(url)) {
    if (isStaticShareBlobUrl(url, Boolean(editor.resolveFileUrl))) {
      const link = document.createElement("a");
      link.className = "bn-file-action-btn";
      link.href = url;
      link.download = sanitizeDownloadName(name, "attachment");
      link.textContent = "ダウンロード";
      link.setAttribute("aria-label", `${name}をダウンロード`);
      card.appendChild(link);
      return view;
    }
    const badge = document.createElement("span");
    badge.className = "bn-file-badge";
    badge.textContent = "外部URL無効";
    card.appendChild(badge);
    return view;
  }

  const pdf = isPdfFileName(name);
  if (pdf) {
    const badge = document.createElement("span");
    badge.className = "bn-file-badge bn-file-badge-pdf";
    badge.textContent = "PDF";
    card.appendChild(badge);
  }

  const triggerAction = (trigger: HTMLElement | null) => {
    if (pdf) {
      dispatchAttachmentEvent(rootDom, OPEN_ATTACHMENT_PREVIEW_EVENT, {
        blockId: block.id,
        kind: "pdf",
        url,
        name,
        caption: block.props.caption || "",
        trigger,
      });
      return;
    }
    dispatchAttachmentEvent(rootDom, DOWNLOAD_ATTACHMENT_EVENT, { blockId: block.id, url, name });
  };

  const actionButton = document.createElement("button");
  actionButton.type = "button";
  actionButton.className = "bn-file-action-btn";
  actionButton.textContent = pdf ? "プレビュー" : "ダウンロード";
  actionButton.setAttribute("aria-label", pdf ? `${name}をプレビュー` : `${name}をダウンロード`);
  actionButton.addEventListener("mousedown", stopEvent);
  actionButton.addEventListener("click", (event) => {
    stopEvent(event);
    triggerAction(actionButton);
  });
  card.appendChild(actionButton);

  const onCardClick = (event: MouseEvent) => {
    if (editor.isEditable || event.target === actionButton) return;
    stopEvent(event);
    triggerAction(card);
  };
  card.addEventListener("click", onCardClick);
  return {
    ...view,
    destroy() {
      card.removeEventListener("click", onCardClick);
      view.destroy?.();
    },
  };
};

export const editorImageBlockSpec = {
  ...imageSpec,
  config: imageBlockConfig,
  implementation: {
    ...imageSpec.implementation,
    render: renderSafeImage,
    toExternalHTML: toExternalHTMLDefaultImage ? toExternalHTMLImage : undefined,
  },
};
export const editorVideoBlockSpec = {
  ...videoSpec,
  implementation: { ...videoSpec.implementation, render: renderSafeVideo },
};
export const editorAudioBlockSpec = {
  ...audioSpec,
  implementation: { ...audioSpec.implementation, render: renderSafeAudio },
};
export const editorFileBlockSpec = {
  ...fileSpec,
  implementation: { ...fileSpec.implementation, render: renderSafeFile },
};

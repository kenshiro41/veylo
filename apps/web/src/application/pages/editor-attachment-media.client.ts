import { isVeyloFileUrl } from "@/application/attachments/attachment-file";
import { getEditorUrlPool } from "@/application/attachments/attachment-url-pool.client";

export type AttachmentPreviewEventDetail = {
  blockId: string;
  kind: "image" | "pdf";
  url: string;
  name: string;
  caption: string;
  alt?: string;
  trigger: HTMLElement | null;
};

export type AttachmentDownloadEventDetail = {
  blockId: string;
  url: string;
  name: string;
};

export const OPEN_ATTACHMENT_PREVIEW_EVENT = "veylo:open-attachment-preview";
export const DOWNLOAD_ATTACHMENT_EVENT = "veylo:download-attachment";

export type DeferredString = {
  promise: Promise<string>;
  resolve: (value: string) => void;
};

export function createDeferredString(): DeferredString {
  let resolve!: (value: string) => void;
  const promise = new Promise<string>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

export function dispatchAttachmentEvent(
  target: HTMLElement,
  name: string,
  detail: AttachmentPreviewEventDetail | AttachmentDownloadEventDetail,
): void {
  target.dispatchEvent(new CustomEvent(name, { bubbles: true, detail }));
}

export function isStaticShareBlobUrl(url: string, hasResolver: boolean): boolean {
  return (
    !hasResolver && typeof location !== "undefined" && url.startsWith(`blob:${location.origin}/`)
  );
}

const ALLOWED_INLINE_DATA_IMAGE = /^data:image\/(?:png|jpeg|webp|gif);/i;

function isAllowedInlineMediaUrl(url: string, hasResolver: boolean): boolean {
  return !hasResolver && (ALLOWED_INLINE_DATA_IMAGE.test(url) || isStaticShareBlobUrl(url, false));
}

function createBlockedNotice(text: string): HTMLDivElement {
  const notice = document.createElement("div");
  notice.className = "bn-attachment-blocked";
  notice.setAttribute("role", "status");
  notice.textContent = text;
  return notice;
}

export function stopEvent(event: Event): void {
  event.preventDefault();
  event.stopPropagation();
}

function createErrorOverlay(label: string, onRetry: () => void): HTMLDivElement {
  const box = document.createElement("div");
  box.className = "bn-attachment-error";
  box.setAttribute("role", "alert");
  const text = document.createElement("span");
  text.textContent = label;
  const button = document.createElement("button");
  button.type = "button";
  button.className = "bn-attachment-retry-btn";
  button.textContent = "再試行";
  button.addEventListener("mousedown", stopEvent);
  button.addEventListener("click", (event) => {
    stopEvent(event);
    onRetry();
  });
  box.append(text, button);
  return box;
}

export function createDeferredResolverEditor<T extends object>(
  editor: T,
  pending: Promise<string>,
): T {
  return new Proxy(editor, {
    get(target, prop, receiver): unknown {
      if (prop === "resolveFileUrl") return () => pending;
      const value: unknown = Reflect.get(target, prop, receiver);
      if (typeof value === "function") {
        return (...args: unknown[]): unknown => Reflect.apply(value, target, args);
      }
      return value;
    },
  });
}

function resolvePooledMedia(
  pool: ReturnType<typeof getEditorUrlPool>,
  editor: { resolveFileUrl?: (url: string) => Promise<string> },
  url: string,
  state: { acquired: boolean },
) {
  if (!pool) return editor.resolveFileUrl?.(url);
  if (!state.acquired) {
    state.acquired = true;
    return pool.acquire(url);
  }
  return pool.resolve(url);
}

export function bindManagedMediaResolution(params: {
  url: string;
  editor: { resolveFileUrl?: (url: string) => Promise<string> };
  host: HTMLElement;
  mediaEl: HTMLImageElement | HTMLVideoElement | HTMLAudioElement;
  pending: DeferredString;
  errorLabel: string;
}): () => void {
  const { url, editor, host, mediaEl, pending, errorLabel } = params;
  const pool = getEditorUrlPool(editor);
  const state = { destroyed: false, acquired: false, settledInitial: false };
  let overlay: HTMLElement | null = null;

  const clearOverlay = () => {
    overlay?.remove();
    overlay = null;
  };
  const showNotice = (el: HTMLElement) => {
    clearOverlay();
    overlay = el;
    mediaEl.hidden = true;
    host.appendChild(el);
  };

  if (!isVeyloFileUrl(url)) {
    if (isAllowedInlineMediaUrl(url, Boolean(editor.resolveFileUrl))) pending.resolve(url);
    else showNotice(createBlockedNotice("外部URLの自動読み込みは無効です"));
    return () => {
      state.destroyed = true;
      clearOverlay();
    };
  }

  const runLoad = async () => {
    clearOverlay();
    mediaEl.hidden = false;
    const resolver = resolvePooledMedia(pool, editor, url, state);
    if (!resolver) return;
    try {
      const blobUrl = await resolver;
      if (state.destroyed) return;
      mediaEl.hidden = false;
      if (!state.settledInitial) {
        state.settledInitial = true;
        pending.resolve(blobUrl);
      } else {
        mediaEl.src = blobUrl;
      }
    } catch {
      if (state.destroyed) return;
      if (state.acquired) {
        state.acquired = false;
        pool?.releaseValue(url);
      }
      showNotice(createErrorOverlay(errorLabel, load));
    }
  };
  const load = () => {
    runLoad().catch(() => {});
  };
  load();
  return () => {
    state.destroyed = true;
    clearOverlay();
    if (state.acquired) {
      state.acquired = false;
      pool?.releaseValue(url);
    }
  };
}

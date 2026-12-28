import {
  type AttachmentBlockType,
  classifyAttachmentBlockType,
  computeScaledDimensions,
  formatByteSize,
  isHeicFile,
  MAX_ATTACHMENT_BYTES,
  MAX_IMAGE_PIXELS,
  replaceFileExtension,
  sniffAttachmentHeader,
} from "@/application/attachments/attachment-file";

export type AttachmentPrepareStage = "validating" | "converting";

export type PreparedAttachmentFile = {
  file: File;
  blockType: AttachmentBlockType;
  converted: boolean;
  resized: boolean;
  originalSize: number;
  finalSize: number;
  notice?: string;
};

type DecodedImage = {
  source: CanvasImageSource;
  width: number;
  height: number;
  release: () => void;
};

const RESIZE_STEPS = [2560, 2048, 1600, 1280, 1024] as const;
const JPEG_QUALITIES = [0.86, 0.76, 0.65, 0.55] as const;
const WEB_SAFE_RASTER_KINDS = new Set(["png", "jpeg", "webp"]);

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new DOMException("添付をキャンセルしました", "AbortError");
  }
}

function decodeViaImageElement(file: File, signal?: AbortSignal): Promise<DecodedImage> {
  return new Promise((resolve, reject) => {
    throwIfAborted(signal);
    const url = URL.createObjectURL(file);
    const image = new Image();
    image.decoding = "async";
    const cleanup = () => {
      signal?.removeEventListener("abort", onAbort);
      URL.revokeObjectURL(url);
    };
    const onAbort = () => {
      cleanup();
      reject(new DOMException("添付をキャンセルしました", "AbortError"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    const onLoad = () => {
      cleanup();
      resolve({
        source: image,
        width: image.naturalWidth,
        height: image.naturalHeight,
        release: () => {
          image.src = "";
        },
      });
    };
    const onError = () => {
      cleanup();
      reject(new Error("画像の読み込みに失敗しました"));
    };
    image.addEventListener("load", onLoad, { once: true });
    image.addEventListener("error", onError, { once: true });
    image.src = url;
  });
}

async function decodeLocalImage(file: File, signal?: AbortSignal): Promise<DecodedImage> {
  throwIfAborted(signal);
  if (typeof createImageBitmap === "function") {
    try {
      const bitmap = await createImageBitmap(file);
      if (signal?.aborted) {
        bitmap.close();
        throw new DOMException("添付をキャンセルしました", "AbortError");
      }
      return {
        source: bitmap,
        width: bitmap.width,
        height: bitmap.height,
        release: () => bitmap.close(),
      };
    } catch (error) {
      if (error instanceof DOMException && error.name === "AbortError") throw error;
    }
  }
  return decodeViaImageElement(file, signal);
}

function renderCanvasBlob(
  decoded: DecodedImage,
  dimensions: { width: number; height: number },
  mimeType: "image/jpeg" | "image/png",
  quality?: number,
): Promise<Blob | null> {
  return new Promise((resolve) => {
    const canvas = document.createElement("canvas");
    canvas.width = dimensions.width;
    canvas.height = dimensions.height;
    const context = canvas.getContext("2d");
    if (!context) {
      canvas.width = 0;
      canvas.height = 0;
      resolve(null);
      return;
    }
    if (mimeType === "image/jpeg") {
      context.fillStyle = "#ffffff";
      context.fillRect(0, 0, canvas.width, canvas.height);
    }
    context.drawImage(decoded.source, 0, 0, canvas.width, canvas.height);
    canvas.toBlob(
      (blob) => {
        canvas.width = 0;
        canvas.height = 0;
        resolve(blob);
      },
      mimeType,
      quality,
    );
  });
}

async function encodeCandidate(
  decoded: DecodedImage,
  preferPng: boolean,
  signal?: AbortSignal,
): Promise<{ blob: Blob; mimeType: "image/jpeg" | "image/png"; resized: boolean } | null> {
  const longest = Math.max(decoded.width, decoded.height);
  const sizes = [longest, ...RESIZE_STEPS.filter((step) => step < longest)];
  for (const maxSide of sizes) {
    throwIfAborted(signal);
    const dims = computeScaledDimensions(decoded.width, decoded.height, maxSide);
    const resized = dims.width < decoded.width || dims.height < decoded.height;
    if (preferPng) {
      const pngBlob = await renderCanvasBlob(decoded, dims, "image/png");
      if (pngBlob && pngBlob.size <= MAX_ATTACHMENT_BYTES) {
        return { blob: pngBlob, mimeType: "image/png", resized };
      }
    }
    for (const quality of JPEG_QUALITIES) {
      throwIfAborted(signal);
      const jpegBlob = await renderCanvasBlob(decoded, dims, "image/jpeg", quality);
      if (jpegBlob && jpegBlob.size <= MAX_ATTACHMENT_BYTES) {
        return { blob: jpegBlob, mimeType: "image/jpeg", resized };
      }
    }
  }
  return null;
}

function buildConversionNotice(
  heic: boolean,
  resized: boolean,
  originalSize: number,
  finalSize: number,
): string {
  if (heic && resized) {
    return `HEIC画像を端末内でJPEG変換・縮小しました（${formatByteSize(originalSize)} → ${formatByteSize(finalSize)}）`;
  }
  if (heic) {
    return `HEIC画像を端末内でJPEG変換しました（${formatByteSize(finalSize)}）`;
  }
  return `画像を端末内で縮小しました（${formatByteSize(originalSize)} → ${formatByteSize(finalSize)}）`;
}

async function convertImageLocally(
  file: File,
  context: { heic: boolean; preferPng: boolean; signal?: AbortSignal },
): Promise<PreparedAttachmentFile> {
  let decoded: DecodedImage;
  try {
    decoded = await decodeLocalImage(file, context.signal);
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") throw error;
    throw new Error(
      context.heic
        ? "このブラウザではHEIC/HEIF形式を変換できません。JPEG・PNG・WebP形式に変換してから添付してください。"
        : "この画像形式はこのブラウザで読み込めませんでした。JPEG・PNG・WebP形式で添付してください。",
      { cause: error },
    );
  }
  try {
    throwIfAborted(context.signal);
    if (
      decoded.width <= 0 ||
      decoded.height <= 0 ||
      decoded.width * decoded.height > MAX_IMAGE_PIXELS
    ) {
      throw new Error(
        "画像の解像度が大きすぎるため処理できません（最大5,000万画素）。縮小してから添付してください。",
      );
    }
    const encoded = await encodeCandidate(decoded, context.preferPng, context.signal);
    if (!encoded) {
      throw new Error("画像を5MB以下に圧縮できませんでした。解像度を下げてから添付してください。");
    }
    const nextName =
      encoded.mimeType === "image/png"
        ? replaceFileExtension(file.name, ".png")
        : replaceFileExtension(file.name, ".jpg");
    const nextFile = new File([encoded.blob], nextName, {
      type: encoded.mimeType,
      lastModified: file.lastModified,
    });
    return {
      file: nextFile,
      blockType: "image",
      converted: true,
      resized: encoded.resized,
      originalSize: file.size,
      finalSize: nextFile.size,
      notice: buildConversionNotice(context.heic, encoded.resized, file.size, nextFile.size),
    };
  } finally {
    decoded.release();
  }
}

/**
 * Validate and, when necessary, safely convert or downscale an attachment strictly inside the browser.
 * Never makes external network requests; rejects unsupported formats and oversized non-images explicitly.
 */
export async function prepareAttachmentFile(
  file: File,
  options?: { signal?: AbortSignal; onStage?: (stage: AttachmentPrepareStage) => void },
): Promise<PreparedAttachmentFile> {
  const signal = options?.signal;
  throwIfAborted(signal);
  options?.onStage?.("validating");
  const headerBuffer = await file.slice(0, 512).arrayBuffer();
  throwIfAborted(signal);
  const sniffed = sniffAttachmentHeader(new Uint8Array(headerBuffer));
  const blockType = classifyAttachmentBlockType(file, sniffed);

  if (blockType !== "image") {
    if (file.size > MAX_ATTACHMENT_BYTES) {
      throw new Error(`添付ファイルは5MBまでです（現在 ${formatByteSize(file.size)}）`);
    }
    return {
      file,
      blockType,
      converted: false,
      resized: false,
      originalSize: file.size,
      finalSize: file.size,
    };
  }

  if (sniffed.kind === "gif") {
    if (file.size > MAX_ATTACHMENT_BYTES) {
      throw new Error("GIF画像は5MBまでです（アニメーション保持のため自動縮小は行いません）");
    }
    return {
      file,
      blockType: "image",
      converted: false,
      resized: false,
      originalSize: file.size,
      finalSize: file.size,
    };
  }

  const heic = isHeicFile(file, sniffed);
  const webSafeRaster = WEB_SAFE_RASTER_KINDS.has(sniffed.kind) && !heic;
  if (webSafeRaster && file.size <= MAX_ATTACHMENT_BYTES) {
    return {
      file,
      blockType: "image",
      converted: false,
      resized: false,
      originalSize: file.size,
      finalSize: file.size,
    };
  }

  options?.onStage?.("converting");
  return convertImageLocally(file, {
    heic,
    preferPng: sniffed.kind === "png",
    signal,
  });
}

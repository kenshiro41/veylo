import {
  type AvatarCrop,
  type AvatarImageSize,
  computeAvatarSourceRect,
} from "@/application/account/avatar-crop";
import { type AvatarMimeType, MAX_AVATAR_BYTES, MAX_AVATAR_INPUT_BYTES } from "@veylo/shared";

const AVATAR_DIMENSION = 256;
const QUALITY_STEPS = [0.86, 0.72, 0.56, 0.42] as const;

export type AvatarCropSource = {
  file: File;
  previewUrl: string;
  width: number;
  height: number;
};

function detectAvatarInputMime(bytes: Uint8Array): AvatarMimeType | "image/gif" | null {
  if (bytes.length >= 4 && [137, 80, 78, 71].every((byte, index) => bytes[index] === byte)) {
    return "image/png";
  }
  if (bytes.length >= 3 && [255, 216, 255].every((byte, index) => bytes[index] === byte)) {
    return "image/jpeg";
  }
  if (
    bytes.length >= 12 &&
    new TextDecoder().decode(bytes.subarray(0, 4)) === "RIFF" &&
    new TextDecoder().decode(bytes.subarray(8, 12)) === "WEBP"
  ) {
    return "image/webp";
  }
  if (bytes.length >= 6 && /^GIF8[79]a$/.test(new TextDecoder().decode(bytes.subarray(0, 6)))) {
    return "image/gif";
  }
  return null;
}

export function validateDecryptedAvatarBytes(bytes: Uint8Array): AvatarMimeType {
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_AVATAR_BYTES) {
    throw new Error("アバター画像のサイズが不正です");
  }
  const mime = detectAvatarInputMime(bytes);
  if (mime !== "image/webp" && mime !== "image/png" && mime !== "image/jpeg") {
    throw new Error("アバター画像の形式が不正です");
  }
  return mime;
}

async function encodeCanvas(
  canvas: OffscreenCanvas | HTMLCanvasElement,
  type: AvatarMimeType,
  quality?: number,
): Promise<Blob | null> {
  if ("convertToBlob" in canvas) {
    return canvas.convertToBlob({ type, quality });
  }
  return new Promise((resolve) => canvas.toBlob(resolve, type, quality));
}

function createSquareCanvas(size: number): OffscreenCanvas | HTMLCanvasElement {
  if (typeof OffscreenCanvas !== "undefined") return new OffscreenCanvas(size, size);
  const canvas = document.createElement("canvas");
  canvas.width = size;
  canvas.height = size;
  return canvas;
}

async function renderCroppedAvatar(
  blob: Blob,
  size: number,
  crop?: AvatarCrop,
): Promise<{ bytes: Uint8Array<ArrayBuffer>; mimeType: AvatarMimeType }> {
  const bitmap = await createImageBitmap(blob);
  try {
    const canvas = createSquareCanvas(size);
    const context = canvas.getContext("2d");
    if (!context) throw new Error("アバター画像を処理できませんでした");
    const rect = computeAvatarSourceRect({ width: bitmap.width, height: bitmap.height }, crop);
    context.drawImage(bitmap, rect.sx, rect.sy, rect.sw, rect.sh, 0, 0, size, size);
    for (const quality of QUALITY_STEPS) {
      const webp = await encodeCanvas(canvas, "image/webp", quality);
      if (webp && webp.type === "image/webp" && webp.size <= MAX_AVATAR_BYTES) {
        return { bytes: new Uint8Array(await webp.arrayBuffer()), mimeType: "image/webp" };
      }
    }
    const png = await encodeCanvas(canvas, "image/png");
    if (png && png.size <= MAX_AVATAR_BYTES) {
      return { bytes: new Uint8Array(await png.arrayBuffer()), mimeType: "image/png" };
    }
    for (const quality of QUALITY_STEPS) {
      const jpeg = await encodeCanvas(canvas, "image/jpeg", quality);
      if (jpeg && jpeg.size <= MAX_AVATAR_BYTES) {
        return { bytes: new Uint8Array(await jpeg.arrayBuffer()), mimeType: "image/jpeg" };
      }
    }
    throw new Error("アバター画像は128KB以内に収まる画像を選んでください");
  } finally {
    bitmap.close();
  }
}

async function readValidatedAvatarBlob(
  file: File,
): Promise<{ blob: Blob; inputBytes: Uint8Array<ArrayBuffer> }> {
  if (file.size === 0) throw new Error("空のファイルはアバターに設定できません");
  if (file.size > MAX_AVATAR_INPUT_BYTES) {
    throw new Error("アバター画像は5MB以内のファイルを選んでください");
  }
  const inputBytes = new Uint8Array(await file.arrayBuffer());
  const detected = detectAvatarInputMime(inputBytes);
  if (!detected) {
    inputBytes.fill(0);
    throw new Error("PNG・JPEG・WebP・GIF形式の画像を選んでください");
  }
  return { blob: new Blob([inputBytes], { type: detected }), inputBytes };
}

async function readAvatarImageSize(blob: Blob): Promise<AvatarImageSize> {
  const bitmap = await createImageBitmap(blob);
  try {
    return { width: bitmap.width, height: bitmap.height };
  } finally {
    bitmap.close();
  }
}

export async function prepareAvatarCropSource(file: File): Promise<AvatarCropSource> {
  const { blob, inputBytes } = await readValidatedAvatarBlob(file);
  try {
    const size = await readAvatarImageSize(blob);
    return {
      file,
      previewUrl: URL.createObjectURL(blob),
      width: size.width,
      height: size.height,
    };
  } finally {
    inputBytes.fill(0);
  }
}

export async function processAvatarFile(
  file: File,
  crop?: AvatarCrop,
): Promise<{ bytes: Uint8Array<ArrayBuffer>; mimeType: AvatarMimeType }> {
  const { blob, inputBytes } = await readValidatedAvatarBlob(file);
  try {
    return await renderCroppedAvatar(blob, AVATAR_DIMENSION, crop);
  } finally {
    inputBytes.fill(0);
  }
}

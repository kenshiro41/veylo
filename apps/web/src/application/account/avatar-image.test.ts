import { afterEach, expect, it, vi } from "vite-plus/test";
import {
  prepareAvatarCropSource,
  processAvatarFile,
  validateDecryptedAvatarBytes,
} from "@/application/account/avatar-image.client";
import { MAX_AVATAR_BYTES, MAX_AVATAR_INPUT_BYTES } from "@veylo/shared";

// Minimal 1x1 valid PNG
const TINY_PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53,
  0xde, 0x00, 0x00, 0x00, 0x0c, 0x49, 0x44, 0x41, 0x54, 0x08, 0xd7, 0x63, 0xf8, 0xcf, 0xc0, 0x00,
  0x00, 0x03, 0x01, 0x01, 0x00, 0x18, 0xdd, 0x8d, 0xb0, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e,
  0x44, 0xae, 0x42, 0x60, 0x82,
]);

const FAKE_JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
const FAKE_WEBP = new Uint8Array([
  0x52, 0x49, 0x46, 0x46, 0x10, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50,
]);
const FAKE_GIF = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x01, 0x00]);

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("validates decrypted avatar bytes for PNG, JPEG, WebP and rejects GIF, empty, oversized, or unknown", () => {
  expect(validateDecryptedAvatarBytes(TINY_PNG)).toBe("image/png");
  expect(validateDecryptedAvatarBytes(FAKE_JPEG)).toBe("image/jpeg");
  expect(validateDecryptedAvatarBytes(FAKE_WEBP)).toBe("image/webp");

  expect(() => validateDecryptedAvatarBytes(new Uint8Array(0))).toThrow(
    "アバター画像のサイズが不正です",
  );
  expect(() => validateDecryptedAvatarBytes(new Uint8Array(MAX_AVATAR_BYTES + 1))).toThrow(
    "アバター画像のサイズが不正です",
  );
  expect(() => validateDecryptedAvatarBytes(FAKE_GIF)).toThrow("アバター画像の形式が不正です");
  expect(() => validateDecryptedAvatarBytes(new Uint8Array([1, 2, 3, 4]))).toThrow(
    "アバター画像の形式が不正です",
  );
});

it("rejects empty, oversized, and unsupported input files", async () => {
  await expect(prepareAvatarCropSource(new File([], "empty.png"))).rejects.toThrow(
    "空のファイルはアバターに設定できません",
  );

  const oversized = new File([new Uint8Array(MAX_AVATAR_INPUT_BYTES + 1)], "huge.png");
  await expect(prepareAvatarCropSource(oversized)).rejects.toThrow(
    "アバター画像は5MB以内のファイルを選んでください",
  );

  const badType = new File([new Uint8Array([0x00, 0x01, 0x02, 0x03])], "notes.txt");
  await expect(processAvatarFile(badType)).rejects.toThrow(
    "PNG・JPEG・WebP・GIF形式の画像を選んでください",
  );
});

it("prepares crop source and processes valid PNG into cropped WebP/PNG/JPEG bytes", async () => {
  const file = new File([TINY_PNG], "avatar.png", { type: "image/png" });
  const source = await prepareAvatarCropSource(file);
  expect(source.width).toBe(1);
  expect(source.height).toBe(1);
  expect(source.previewUrl).toMatch(/^blob:/);
  URL.revokeObjectURL(source.previewUrl);

  const processed = await processAvatarFile(file, { zoom: 1, offsetX: 0, offsetY: 0 });
  expect(["image/webp", "image/png", "image/jpeg"]).toContain(processed.mimeType);
  expect(processed.bytes.byteLength).toBeGreaterThan(0);
  expect(processed.bytes.byteLength).toBeLessThanOrEqual(MAX_AVATAR_BYTES);
});

function stubToBlob(resolveBlob: (type?: string) => Blob | null) {
  return vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation((cb, type) => {
    cb(resolveBlob(type));
  });
}

function pngFallbackBlob(huge: Blob, png: Blob, jpeg: Blob) {
  return (type?: string) => {
    if (type === "image/webp") return huge;
    if (type === "image/png") return png;
    return jpeg;
  };
}

function jpegFallbackBlob(huge: Blob, jpeg: Blob) {
  return (type?: string) => (type === "image/jpeg" ? jpeg : huge);
}

it("falls back to HTMLCanvasElement, PNG, JPEG, and throws when encoded output exceeds 128KB", async () => {
  const file = new File([TINY_PNG], "avatar.png", { type: "image/png" });
  const hugeBlob = new Blob([new Uint8Array(MAX_AVATAR_BYTES + 10)], { type: "image/webp" });
  const smallPng = new Blob([TINY_PNG], { type: "image/png" });
  const smallJpeg = new Blob([FAKE_JPEG], { type: "image/jpeg" });

  // Stub OffscreenCanvas out so HTMLCanvasElement path runs
  vi.stubGlobal("OffscreenCanvas", undefined);

  // Case 1: webp too big -> falls back to png
  const toBlobSpy = stubToBlob(pngFallbackBlob(hugeBlob, smallPng, smallJpeg));
  const pngResult = await processAvatarFile(file);
  expect(pngResult.mimeType).toBe("image/png");

  // Case 2: webp and png too big -> falls back to jpeg
  toBlobSpy.mockRestore();
  const toBlobSpy2 = stubToBlob(jpegFallbackBlob(hugeBlob, smallJpeg));
  const jpegResult = await processAvatarFile(file);
  expect(jpegResult.mimeType).toBe("image/jpeg");

  // Case 3: all formats too big -> throws 128KB error
  toBlobSpy2.mockRestore();
  stubToBlob(() => hugeBlob);
  await expect(processAvatarFile(file)).rejects.toThrow(
    "アバター画像は128KB以内に収まる画像を選んでください",
  );

  // Case 4: missing 2D context -> throws processing error
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValueOnce(null);
  await expect(processAvatarFile(file)).rejects.toThrow("アバター画像を処理できませんでした");
});

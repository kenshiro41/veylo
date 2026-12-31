import { describe, expect, it, vi } from "vite-plus/test";
import {
  classifyAttachmentBlockType,
  computeScaledDimensions,
  fileExtension,
  formatByteSize,
  isHeicFile,
  isPdfFileName,
  isUnsafeInlineImage,
  isVeyloFileUrl,
  replaceFileExtension,
  sanitizeDownloadName,
  sniffAttachmentHeader,
} from "@/application/attachments/attachment-file";
import { createAttachmentUrlPool } from "@/application/attachments/attachment-url-pool.client";

function asciiBytes(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

describe("attachment-file pure utilities", () => {
  it.for([
    ["PNG", new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), { kind: "png" }],
    ["JPEG", new Uint8Array([0xff, 0xd8, 0xff, 0xe0]), { kind: "jpeg" }],
    ["GIF89a", asciiBytes("GIF89a"), { kind: "gif" }],
    ["WEBP", asciiBytes("RIFF\x00\x00\x00\x00WEBP"), { kind: "webp" }],
    ["PDF 1.7", asciiBytes("%PDF-1.7\n%"), { kind: "pdf", pdfVersion: "1.7" }],
    ["PDF bare", asciiBytes("%PDF-"), { kind: "pdf", pdfVersion: null }],
    ["BMP", new Uint8Array([0x42, 0x4d, 0x00, 0x00]), { kind: "bmp" }],
    ["HEIC major", asciiBytes("\x00\x00\x00\x18ftypheic\x00\x00\x00\x00"), { kind: "heic" }],
    [
      "HEIC compat mif1",
      asciiBytes("\x00\x00\x00\x18ftypmp42\x00\x00\x00\x00mif1heic"),
      { kind: "heic" },
    ],
    ["AVIF", asciiBytes("\x00\x00\x00\x18ftypavif\x00\x00\x00\x00"), { kind: "avif" }],
    ["SVG", asciiBytes('<svg xmlns="http://www.w3.org/2000/svg"></svg>'), { kind: "svg" }],
    ["XML SVG", asciiBytes('<?xml version="1.0"?><svg></svg>'), { kind: "svg" }],
    ["HTML", asciiBytes("<!DOCTYPE html><html><body>x</body></html>"), { kind: "html" }],
    ["Unknown text", asciiBytes("hello world"), { kind: "unknown" }],
  ] as const)("sniffs magic bytes for %s", ([_label, bytes, expected]) => {
    expect(sniffAttachmentHeader(bytes)).toStrictEqual(expected);
  });

  it.for([
    ["photo.png", "image/png", { kind: "png" as const }, "image"],
    ["camera.heic", "image/heic", { kind: "heic" as const }, "image"],
    ["vector.svg", "image/svg+xml", { kind: "svg" as const }, "file"],
    ["spoofed.png", "image/png", { kind: "svg" as const }, "file"],
    ["spoofed.jpg", "image/jpeg", { kind: "html" as const }, "file"],
    ["doc.pdf", "application/pdf", { kind: "pdf" as const, pdfVersion: "1.7" }, "file"],
    ["clip.mp4", "video/mp4", { kind: "unknown" as const }, "video"],
    ["voice.m4a", "", { kind: "unknown" as const }, "audio"],
    ["archive.zip", "application/zip", { kind: "unknown" as const }, "file"],
  ] as const)("classifies %s (%s) safely as %s", ([name, type, sniffed, expected]) => {
    expect(classifyAttachmentBlockType({ name, type }, sniffed)).toBe(expected);
  });

  it("detects HEIC, PDF, unsafe inline images, and valid veylo-file URLs", () => {
    expect(isHeicFile({ name: "a.HEIC", type: "" }, { kind: "unknown" })).toBe(true);
    expect(isHeicFile({ name: "a.bin", type: "image/heif" }, { kind: "unknown" })).toBe(true);
    expect(isHeicFile({ name: "a.jpg", type: "image/jpeg" }, { kind: "heic" })).toBe(true);
    expect(isHeicFile({ name: "a.jpg", type: "image/jpeg" }, { kind: "jpeg" })).toBe(false);

    expect(isUnsafeInlineImage({ name: "x.svg", type: "" }, { kind: "unknown" })).toBe(true);
    expect(isUnsafeInlineImage({ name: "x.html", type: "text/plain" }, { kind: "unknown" })).toBe(
      true,
    );
    expect(isUnsafeInlineImage({ name: "x.png", type: "image/png" }, { kind: "png" })).toBe(false);

    expect(isPdfFileName("report.PDF")).toBe(true);
    expect(isPdfFileName("report.txt")).toBe(false);
    expect(fileExtension("dir/photo.JPEG")).toBe(".jpeg");
    expect(fileExtension("README")).toBe("");

    expect(isVeyloFileUrl(`veylo-file:${crypto.randomUUID()}`)).toBe(true);
    expect(isVeyloFileUrl("https://example.com/a.png")).toBe(false);
    expect(isVeyloFileUrl("javascript:alert(1)")).toBe(false);
  });

  it("scales dimensions, formats sizes, replaces extensions, and sanitizes download names", () => {
    expect(computeScaledDimensions(4000, 2000, 2000)).toStrictEqual({ width: 2000, height: 1000 });
    expect(computeScaledDimensions(800, 600, 2000)).toStrictEqual({ width: 800, height: 600 });
    expect(replaceFileExtension("photo.heic", ".jpg")).toBe("photo.jpg");
    expect(replaceFileExtension("capture", "jpg")).toBe("capture.jpg");
    expect(formatByteSize(512)).toBe("512 B");
    expect(formatByteSize(2048)).toBe("2.0 KB");
    expect(formatByteSize(3.5 * 1024 * 1024)).toBe("3.50 MB");
    expect(sanitizeDownloadName("../evil:name?.pdf")).toBe("_evil_name_.pdf");
    expect(sanitizeDownloadName("...", "fallback.bin")).toBe("fallback.bin");
  });
});

describe("createAttachmentUrlPool", () => {
  it("deduplicates concurrent resolutions, ref-counts managed blocks, and revokes on release", async () => {
    const resolved: string[] = [];
    const revoked: string[] = [];
    const resolveUrl = vi.fn(async (value: string) => {
      const url = `blob:${value}:${resolved.length + 1}`;
      resolved.push(url);
      return url;
    });
    const releaseUrl = vi.fn((url: string) => {
      revoked.push(url);
    });
    const pool = createAttachmentUrlPool({ resolveUrl, releaseUrl });

    const [first, second] = await Promise.all([
      pool.acquire("veylo-file:a"),
      pool.acquire("veylo-file:a"),
    ]);
    expect(first).toBe("blob:veylo-file:a:1");
    expect(second).toBe(first);
    expect(resolveUrl).toHaveBeenCalledTimes(1);

    pool.releaseValue("veylo-file:a");
    expect(revoked).toStrictEqual([]);
    pool.releaseValue("veylo-file:a");
    expect(revoked).toStrictEqual(["blob:veylo-file:a:1"]);

    // Subsequent acquire after release re-resolves cleanly.
    const third = await pool.acquire("veylo-file:a");
    expect(third).toBe("blob:veylo-file:a:2");
    pool.release();
    expect(revoked).toStrictEqual(["blob:veylo-file:a:1", "blob:veylo-file:a:2"]);
  });

  it("evicts failed resolutions so retries work and revokes URLs resolved after pool release", async () => {
    const revoked: string[] = [];
    const pending = Promise.withResolvers<string>();
    const resolveUrl = vi
      .fn<(value: string) => Promise<string>>()
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce("blob:recovered")
      .mockReturnValueOnce(pending.promise);
    const pool = createAttachmentUrlPool({
      resolveUrl,
      releaseUrl: (url) => revoked.push(url),
    });

    await expect(pool.acquire("veylo-file:retry")).rejects.toThrow("offline");
    expect(await pool.acquire("veylo-file:retry")).toBe("blob:recovered");

    const late = pool.resolve("veylo-file:late");
    pool.release();
    pending.resolve("blob:late");
    expect(await late).toBe("blob:late");
    expect(revoked).toStrictEqual(["blob:recovered", "blob:late"]);
  });
});

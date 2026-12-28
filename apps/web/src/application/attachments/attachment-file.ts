export const MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024;
export const MAX_IMAGE_PIXELS = 50_000_000;
const VEYLO_FILE_URL_PATTERN = /^veylo-file:[0-9a-f-]{36}$/u;

export type AttachmentBlockType = "image" | "video" | "audio" | "file";

export type SniffedAttachmentFormat =
  | { kind: "png" }
  | { kind: "jpeg" }
  | { kind: "gif" }
  | { kind: "webp" }
  | { kind: "pdf"; pdfVersion: string | null }
  | { kind: "heic" }
  | { kind: "avif" }
  | { kind: "bmp" }
  | { kind: "svg" }
  | { kind: "html" }
  | { kind: "unknown" };

const HEIC_BRANDS = new Set(["heic", "heix", "hevc", "hevx", "heim", "heis", "mif1", "msf1"]);
const AVIF_BRANDS = new Set(["avif", "avis"]);
const UNSAFE_IMAGE_EXTENSIONS = new Set([".svg", ".svgz", ".html", ".htm", ".xhtml"]);
const RASTER_IMAGE_EXTENSIONS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".avif",
  ".bmp",
  ".heic",
  ".heif",
]);
const VIDEO_EXTENSIONS = new Set([".mp4", ".webm", ".mov", ".m4v", ".ogv"]);
const AUDIO_EXTENSIONS = new Set([".mp3", ".wav", ".m4a", ".ogg", ".flac", ".aac", ".opus"]);

/** Return whether the string is a strictly formatted local Veylo encrypted attachment reference. */
export function isVeyloFileUrl(value: string): boolean {
  return VEYLO_FILE_URL_PATTERN.test(value);
}

/** Return the lowercase file extension including leading dot, or an empty string if absent. */
export function fileExtension(name: string): string {
  const base = name.trim().split(/[\\/]/u).pop() ?? "";
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(dot).toLowerCase() : "";
}

/** Return whether a file name uses the `.pdf` extension. */
export function isPdfFileName(name: string): boolean {
  return fileExtension(name) === ".pdf";
}

function matchPrefix(bytes: Uint8Array, expected: readonly number[], offset = 0): boolean {
  if (bytes.length < offset + expected.length) return false;
  return expected.every((value, index) => bytes[offset + index] === value);
}

function decodeAscii(bytes: Uint8Array, start: number, end: number): string {
  const slice = bytes.subarray(start, Math.min(end, bytes.length));
  return String.fromCharCode(...slice);
}

function sniffIsoBmff(bytes: Uint8Array): SniffedAttachmentFormat | null {
  if (bytes.length < 12 || decodeAscii(bytes, 4, 8) !== "ftyp") return null;
  const major = decodeAscii(bytes, 8, 12).toLowerCase();
  if (HEIC_BRANDS.has(major)) return { kind: "heic" };
  if (AVIF_BRANDS.has(major)) return { kind: "avif" };
  const limit = Math.min(bytes.length, 32);
  for (let offset = 16; offset + 4 <= limit; offset += 4) {
    const brand = decodeAscii(bytes, offset, offset + 4).toLowerCase();
    if (HEIC_BRANDS.has(brand)) return { kind: "heic" };
    if (AVIF_BRANDS.has(brand)) return { kind: "avif" };
  }
  return null;
}

function sniffTextMarkup(bytes: Uint8Array): SniffedAttachmentFormat | null {
  const sample = new TextDecoder("utf-8", { fatal: false })
    .decode(bytes.subarray(0, 512))
    .replace(/^\uFEFF/u, "")
    .trimStart()
    .toLowerCase();
  if (sample.startsWith("<svg") || (sample.startsWith("<?xml") && sample.includes("<svg"))) {
    return { kind: "svg" };
  }
  if (
    sample.startsWith("<!doctype html") ||
    sample.startsWith("<html") ||
    sample.startsWith("<script")
  ) {
    return { kind: "html" };
  }
  return null;
}

/** Sniff attachment file format strictly from leading magic bytes. */
export function sniffAttachmentHeader(bytes: Uint8Array): SniffedAttachmentFormat {
  if (matchPrefix(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) {
    return { kind: "png" };
  }
  if (matchPrefix(bytes, [0xff, 0xd8, 0xff])) return { kind: "jpeg" };
  if (/^GIF8[79]a$/u.test(decodeAscii(bytes, 0, 6))) return { kind: "gif" };
  if (decodeAscii(bytes, 0, 4) === "RIFF" && decodeAscii(bytes, 8, 12) === "WEBP") {
    return { kind: "webp" };
  }
  if (decodeAscii(bytes, 0, 5) === "%PDF-") {
    const match = /^%PDF-(\d+\.\d+)/u.exec(decodeAscii(bytes, 0, 12));
    return { kind: "pdf", pdfVersion: match?.[1] ?? null };
  }
  if (matchPrefix(bytes, [0x42, 0x4d])) return { kind: "bmp" };
  const iso = sniffIsoBmff(bytes);
  if (iso) return iso;
  return sniffTextMarkup(bytes) ?? { kind: "unknown" };
}

/** Return true when a file is HEIC/HEIF by magic bytes, MIME type, or extension. */
export function isHeicFile(
  file: { name: string; type: string },
  sniffed: SniffedAttachmentFormat,
): boolean {
  if (sniffed.kind === "heic") return true;
  const mime = file.type.toLowerCase();
  if (mime === "image/heic" || mime === "image/heif" || mime === "image/heic-sequence") {
    return true;
  }
  const ext = fileExtension(file.name);
  return ext === ".heic" || ext === ".heif";
}

/** Return true when an attachment should never be rendered as an inline image (SVG/HTML). */
export function isUnsafeInlineImage(
  file: { name: string; type: string },
  sniffed: SniffedAttachmentFormat,
): boolean {
  if (sniffed.kind === "svg" || sniffed.kind === "html") return true;
  const mime = file.type.toLowerCase();
  if (
    mime === "image/svg+xml" ||
    mime === "text/html" ||
    mime === "application/xhtml+xml" ||
    mime === "text/xml"
  ) {
    return true;
  }
  return UNSAFE_IMAGE_EXTENSIONS.has(fileExtension(file.name));
}

/** Classify a file into its BlockNote block type while forcing SVG/HTML/PDF into `file`. */
export function classifyAttachmentBlockType(
  file: { name: string; type: string },
  sniffed: SniffedAttachmentFormat,
): AttachmentBlockType {
  if (isUnsafeInlineImage(file, sniffed) || sniffed.kind === "pdf") return "file";
  if (
    sniffed.kind === "png" ||
    sniffed.kind === "jpeg" ||
    sniffed.kind === "gif" ||
    sniffed.kind === "webp" ||
    sniffed.kind === "heic" ||
    sniffed.kind === "avif" ||
    sniffed.kind === "bmp"
  ) {
    return "image";
  }
  const mime = file.type.toLowerCase();
  const ext = fileExtension(file.name);
  if (mime.startsWith("image/") || RASTER_IMAGE_EXTENSIONS.has(ext)) return "image";
  if (mime.startsWith("video/") || VIDEO_EXTENSIONS.has(ext)) return "video";
  if (mime.startsWith("audio/") || AUDIO_EXTENSIONS.has(ext)) return "audio";
  return "file";
}

/** Compute aspect-ratio-preserving dimensions bounded by `maxSide` without upscaling. */
export function computeScaledDimensions(
  width: number,
  height: number,
  maxSide: number,
): { width: number; height: number } {
  const longest = Math.max(width, height);
  if (longest <= maxSide || longest <= 0) {
    return { width: Math.max(1, Math.round(width)), height: Math.max(1, Math.round(height)) };
  }
  const scale = maxSide / longest;
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
}

/** Replace or append a file extension while preserving the base name. */
export function replaceFileExtension(name: string, nextExt: string): string {
  const trimmed = name.trim() || "image";
  const normalizedExt = nextExt.startsWith(".") ? nextExt : `.${nextExt}`;
  const dot = trimmed.lastIndexOf(".");
  if (dot <= 0) return `${trimmed}${normalizedExt}`;
  return `${trimmed.slice(0, dot)}${normalizedExt}`;
}

/** Format byte size into a compact Japanese/SI-friendly string for UI display. */
export function formatByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(kb >= 100 ? 0 : 1)} KB`;
  const mb = kb / 1024;
  return `${mb.toFixed(mb >= 10 ? 1 : 2)} MB`;
}

const UNSAFE_FILENAME_CHARS = new Set(["/", "\\", ":", "*", "?", '"', "<", ">", "|"]);

/** Sanitize an untrusted attachment filename for `<a download>` attributes. */
export function sanitizeDownloadName(name: string, fallback = "attachment"): string {
  let out = "";
  for (const ch of name) {
    const code = ch.codePointAt(0) ?? 0;
    out += code < 0x20 || code === 0x7f || UNSAFE_FILENAME_CHARS.has(ch) ? "_" : ch;
  }
  const cleaned = out.replace(/^\.+/u, "").trim();
  return cleaned || fallback;
}

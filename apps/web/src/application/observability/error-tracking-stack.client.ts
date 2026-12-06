import type { PostHogStackFrame } from "@/application/observability/error-tracking-types.client";

const UUID_PATTERN = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const SAFE_FILENAME_PATTERN = /^\/(?:assets\/)?[A-Za-z0-9._-]{1,80}\.(?:js|mjs|ts|tsx)$/;
const SAFE_FUNCTION_PATTERN = /^[A-Za-z_$][A-Za-z0-9_$.<>]{0,63}$/;
const UNSAFE_SCHEME_PATTERN = /^(?:chrome|moz|safari(?:-web)?)-extension:|^(?:blob|data):/i;

function normalizeUrlPathname(rawUrl: string): string | null {
  try {
    const url = new URL(rawUrl, "https://veylo.local");
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;
    const segments = url.pathname.split("/").filter(Boolean);
    const basename = segments.at(-1);
    if (!basename || UUID_PATTERN.test(basename)) return null;
    return segments.at(-2) === "assets" ? `/assets/${basename}` : `/${basename}`;
  } catch {
    return null;
  }
}

export function sanitizeFilename(rawLocation: string): string | null {
  const withoutQuery = rawLocation.split(/[?#]/)[0]?.trim() ?? "";
  if (!withoutQuery || UNSAFE_SCHEME_PATTERN.test(withoutQuery)) return null;
  const normalized = normalizeUrlPathname(withoutQuery);
  return normalized && SAFE_FILENAME_PATTERN.test(normalized) ? normalized : null;
}

export function sanitizeFunctionName(rawName?: string): string {
  const cleaned = (rawName ?? "").trim().replace(/^(?:async\s+)?(?:Object\.)?/, "");
  const isSafe =
    Boolean(cleaned) && !UUID_PATTERN.test(cleaned) && SAFE_FUNCTION_PATTERN.test(cleaned);
  return isSafe ? cleaned : "anonymous";
}

function parseFrameLocation(
  raw: string,
): { location: string; lineno: number; colno: number } | null {
  const match = /^(.*):(\d+):(\d+)$/.exec(raw.trim());
  if (!match) return null;
  const lineno = Number(match[2]);
  const colno = Number(match[3]);
  const validRange = lineno >= 1 && lineno <= 10_000_000 && colno >= 1 && colno <= 10_000_000;
  return validRange ? { location: match[1], lineno, colno } : null;
}

function splitStackFrameParts(trimmed: string): { fnName?: string; target: string } | null {
  if (trimmed.startsWith("at ")) {
    const body = trimmed.slice(3).trim();
    const parenStart = body.lastIndexOf("(");
    if (parenStart !== -1 && body.endsWith(")")) {
      return { fnName: body.slice(0, parenStart).trim(), target: body.slice(parenStart + 1, -1) };
    }
    return { target: body };
  }
  const atIndex = trimmed.indexOf("@");
  return atIndex !== -1
    ? { fnName: trimmed.slice(0, atIndex), target: trimmed.slice(atIndex + 1) }
    : null;
}

export function parseStackLine(line: string): PostHogStackFrame | null {
  const parts = splitStackFrameParts(line.trim());
  const parsed = parts ? parseFrameLocation(parts.target) : null;
  const filename = parsed ? sanitizeFilename(parsed.location) : null;
  if (!parts || !parsed || !filename) return null;
  return {
    platform: "web:javascript",
    filename,
    function: sanitizeFunctionName(parts.fnName),
    lineno: parsed.lineno,
    colno: parsed.colno,
    in_app: true,
  };
}

export function sanitizeStackFrames(stack: unknown): {
  frames: PostHogStackFrame[];
  fromExtension: boolean;
} {
  if (typeof stack !== "string" || !stack) return { frames: [], fromExtension: false };
  if (/(?:chrome|moz|safari(?:-web)?)-extension:\/\//i.test(stack)) {
    return { frames: [], fromExtension: true };
  }
  const frames: PostHogStackFrame[] = [];
  for (const line of stack.split("\n")) {
    const frame = parseStackLine(line);
    if (frame) frames.push(frame);
    if (frames.length >= 15) break;
  }
  return { frames, fromExtension: false };
}

export function isValidStackFrame(frame: PostHogStackFrame): boolean {
  const validPath =
    SAFE_FILENAME_PATTERN.test(frame.filename) && !UUID_PATTERN.test(frame.filename);
  const validPos =
    Number.isInteger(frame.lineno) &&
    frame.lineno > 0 &&
    Number.isInteger(frame.colno) &&
    frame.colno > 0;
  return validPath && SAFE_FUNCTION_PATTERN.test(frame.function) && validPos;
}

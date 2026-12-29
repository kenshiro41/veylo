export const MATH_BLOCK_TYPE = "math" as const;
export const INLINE_MATH_TYPE = "inlineMath" as const;
export const MAX_MATH_LATEX_LENGTH = 4000;

const FORBIDDEN_MATH_COMMANDS = new Set([
  "href",
  "url",
  "includegraphics",
  "htmlid",
  "htmlclass",
  "htmlstyle",
  "htmldata",
  "class",
  "style",
  "cssid",
  "write",
  "input",
  "include",
  "openin",
  "openout",
  "read",
  "catcode",
  "def",
  "gdef",
  "edef",
  "xdef",
  "let",
  "global",
  "newcommand",
  "renewcommand",
  "providecommand",
]);

export type MathValidationResult =
  | { ok: true; latex: string; empty: boolean }
  | { ok: false; latex: string; reason: string };

export type InlineMathSegment =
  | { kind: "text"; value: string }
  | { kind: "inlineMath"; latex: string };

function isControlChar(code: number): boolean {
  return (code < 0x20 && code !== 0x09 && code !== 0x0a) || code === 0x7f;
}

function stripDisallowedControls(input: string): string {
  const normalized = input.replaceAll("\r\n", "\n").replaceAll("\r", "\n");
  let out = "";
  for (let index = 0; index < normalized.length; index++) {
    const code = normalized.charCodeAt(index);
    if (!isControlChar(code)) out += normalized[index];
  }
  return out;
}

/** Normalize persisted or user-entered LaTeX text into a safe bounded string. */
export function normalizeMathLatex(value: unknown): string {
  if (typeof value !== "string") return "";
  return stripDisallowedControls(value).slice(0, MAX_MATH_LATEX_LENGTH);
}

function isAsciiLetter(code: number): boolean {
  return (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a);
}

/**
 * Scan LaTeX source in linear time for disallowed TeX/HTML/network/macro-definition commands.
 * Counts backslash runs so matrix line breaks (`\\`) are never confused with command prefixes.
 */
export function findForbiddenMathCommand(latex: string): string | null {
  let index = 0;
  while (index < latex.length) {
    if (latex[index] !== "\\") {
      index++;
      continue;
    }
    let slashCount = 0;
    while (index < latex.length && latex[index] === "\\") {
      slashCount++;
      index++;
    }
    if (slashCount % 2 === 0) continue;
    const start = index;
    while (index < latex.length && isAsciiLetter(latex.charCodeAt(index))) {
      index++;
    }
    if (index === start) continue;
    const name = latex.slice(start, index);
    if (FORBIDDEN_MATH_COMMANDS.has(name.toLowerCase())) {
      return `\\${name}`;
    }
  }
  return null;
}

/** Validate LaTeX source against length limits and forbidden commands before local rendering. */
export function validateMathLatex(raw: unknown): MathValidationResult {
  if (typeof raw !== "string") {
    return { ok: true, latex: "", empty: true };
  }
  const cleaned = stripDisallowedControls(raw);
  if (cleaned.length > MAX_MATH_LATEX_LENGTH) {
    return {
      ok: false,
      latex: cleaned.slice(0, MAX_MATH_LATEX_LENGTH),
      reason: `数式が長すぎます（${MAX_MATH_LATEX_LENGTH}文字以内）`,
    };
  }
  if (!cleaned.trim()) {
    return { ok: true, latex: "", empty: true };
  }
  const forbidden = findForbiddenMathCommand(cleaned);
  if (forbidden) {
    return {
      ok: false,
      latex: cleaned,
      reason: `安全のためコマンド ${forbidden} は使用できません`,
    };
  }
  return { ok: true, latex: cleaned, empty: false };
}

/** Extract display LaTeX from a single-paragraph `$$...$$` block if unambiguous. */
export function extractBlockMathLatex(rawText: string): string | null {
  const trimmed = rawText.trim();
  if (trimmed.length <= 4 || !trimmed.startsWith("$$") || !trimmed.endsWith("$$")) {
    return null;
  }
  const inner = trimmed.slice(2, -2).trim();
  if (!inner || inner.includes("$$")) return null;
  return normalizeMathLatex(inner);
}

function isEscaped(text: string, index: number): boolean {
  let slashes = 0;
  for (let cursor = index - 1; cursor >= 0 && text[cursor] === "\\"; cursor--) {
    slashes++;
  }
  return slashes % 2 === 1;
}

function isWhitespace(char: string | undefined): boolean {
  return char === " " || char === "\t" || char === "\n" || char === "\r";
}

function isAsciiDigit(char: string | undefined): boolean {
  if (!char) return false;
  const code = char.charCodeAt(0);
  return code >= 0x30 && code <= 0x39;
}

function isClosingDollar(text: string, pos: number): boolean {
  if (text[pos] !== "$" || isEscaped(text, pos)) return false;
  if (isWhitespace(text[pos - 1])) return false;
  if (text[pos + 1] === "$" || isAsciiDigit(text[pos + 1])) return false;
  return true;
}

function findInlineMathEnd(text: string, openIndex: number): number {
  const next = text[openIndex + 1];
  if (!next || next === "$" || isWhitespace(next)) return -1;
  for (let pos = openIndex + 2; pos < text.length; pos++) {
    if (text[pos] === "\n" || text[pos] === "\r") return -1;
    if (isClosingDollar(text, pos)) return pos;
  }
  return -1;
}

function appendTextSegment(segments: InlineMathSegment[], value: string): void {
  if (!value) return;
  const last = segments.at(-1);
  if (last && last.kind === "text") {
    last.value += value;
  } else {
    segments.push({ kind: "text", value });
  }
}

/** Split plain text into literal runs and valid `$...$` inline LaTeX segments without matching currency. */
export function splitInlineMathText(text: string): InlineMathSegment[] {
  if (!text.includes("$")) return text ? [{ kind: "text", value: text }] : [];
  const segments: InlineMathSegment[] = [];
  let cursor = 0;
  let index = 0;
  while (index < text.length) {
    if (text[index] !== "$" || isEscaped(text, index)) {
      index++;
      continue;
    }
    if (text[index + 1] === "$") {
      index += 2;
      continue;
    }
    const closeIndex = findInlineMathEnd(text, index);
    if (closeIndex < 0) {
      index++;
      continue;
    }
    const latex = normalizeMathLatex(text.slice(index + 1, closeIndex));
    if (!latex.trim()) {
      index = closeIndex + 1;
      continue;
    }
    appendTextSegment(segments, text.slice(cursor, index));
    segments.push({ kind: "inlineMath", latex });
    cursor = closeIndex + 1;
    index = cursor;
  }
  appendTextSegment(segments, text.slice(cursor));
  return segments;
}

export function createInlineMathContent(latex: string): {
  type: typeof INLINE_MATH_TYPE;
  props: { latex: string };
} {
  return {
    type: INLINE_MATH_TYPE,
    props: { latex: normalizeMathLatex(latex) },
  };
}

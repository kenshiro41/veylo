import { isRecord } from "@veylo/shared";

export const CALLOUT_VARIANTS = ["info", "tip", "warning", "danger"] as const;

export type CalloutVariant = (typeof CALLOUT_VARIANTS)[number];

export type CalloutVariantMeta = {
  variant: CalloutVariant;
  label: string;
  description: string;
  iconName: "info" | "tip" | "alert" | "danger";
};

export const CALLOUT_VARIANT_META: Record<CalloutVariant, CalloutVariantMeta> = {
  info: {
    variant: "info",
    label: "情報",
    description: "補足や前提知識",
    iconName: "info",
  },
  tip: {
    variant: "tip",
    label: "ヒント",
    description: "おすすめの操作やコツ",
    iconName: "tip",
  },
  warning: {
    variant: "warning",
    label: "注意",
    description: "気をつけるべき点",
    iconName: "alert",
  },
  danger: {
    variant: "danger",
    label: "警告",
    description: "重要な制約や危険事項",
    iconName: "danger",
  },
};

const CALLOUT_PREFIX_MAP: Record<string, CalloutVariant> = {
  note: "info",
  info: "info",
  tip: "tip",
  warning: "warning",
  important: "warning",
  caution: "danger",
  danger: "danger",
  情報: "info",
  ヒント: "tip",
  注意: "warning",
  警告: "danger",
};

/** Normalize arbitrary persisted values into a supported callout variant. */
export function normalizeCalloutVariant(value: unknown): CalloutVariant {
  return CALLOUT_VARIANTS.find((variant) => variant === value) ?? "info";
}

/** Cycle to the next callout variant for single-click / keyboard variant changes. */
export function nextCalloutVariant(current: CalloutVariant): CalloutVariant {
  const index = CALLOUT_VARIANTS.indexOf(current);
  return CALLOUT_VARIANTS[(index + 1) % CALLOUT_VARIANTS.length];
}

/**
 * Detect GitHub/Notion alert prefixes (`[!NOTE]`, `[!WARNING]`, etc.) and Veylo's exported
 * Japanese callout labels (`[情報]`, `[ヒント]`, `[注意]`, `[警告]`).
 * Direct `tryParseMarkdownToBlocks` yields `quote` because Markdown lacks a native callout block,
 * while `prepareNotionImport` uses this matcher to restore `callout` blocks losslessly.
 */
export function inferCalloutVariantFromText(
  rawText: string,
): { variant: CalloutVariant; stripped: string } | null {
  const match = rawText.match(
    /^\s*\[(!(?:NOTE|INFO|TIP|WARNING|IMPORTANT|CAUTION|DANGER)|情報|ヒント|注意|警告)\](?:\s+|$)/i,
  );
  if (!match) return null;
  const key = match[1].replace(/^!/, "").toLowerCase();
  const variant = CALLOUT_PREFIX_MAP[key];
  return { variant, stripped: rawText.slice(match[0].length) };
}

export type TocHeadingEntry = {
  id: string;
  level: 1 | 2 | 3 | 4 | 5 | 6;
  text: string;
  depth: number;
  duplicateIndex: number;
};

function inlinePartText(part: unknown): string {
  if (typeof part === "string") return part;
  if (!isRecord(part)) return "";
  if (typeof part.text === "string") return part.text;
  if (part.type === "pageMention" && isRecord(part.props)) {
    const fallback = part.props.fallbackTitle;
    return typeof fallback === "string" && fallback.trim() ? fallback : "";
  }
  if (part.type === "inlineMath" && isRecord(part.props)) {
    const latex = part.props.latex;
    return typeof latex === "string" && latex.trim() ? latex : "";
  }
  return Array.isArray(part.content) ? extractPlainInlineText(part.content) : "";
}

function extractPlainInlineText(value: unknown): string {
  if (typeof value === "string") return value;
  if (!Array.isArray(value)) return "";
  let out = "";
  for (const part of value) out += inlinePartText(part);
  return out;
}

function clampHeadingLevel(raw: unknown): 1 | 2 | 3 | 4 | 5 | 6 {
  if (raw === 1 || raw === 2 || raw === 3 || raw === 4 || raw === 5 || raw === 6) {
    return raw;
  }
  return 1;
}

type RawHeading = {
  id: string;
  level: 1 | 2 | 3 | 4 | 5 | 6;
  text: string;
};

function collectHeadings(blocks: readonly unknown[], out: RawHeading[]): void {
  for (const candidate of blocks) {
    if (!isRecord(candidate)) continue;
    if (candidate.type === "heading" && typeof candidate.id === "string" && candidate.id) {
      const props = isRecord(candidate.props) ? candidate.props : {};
      const text = extractPlainInlineText(candidate.content).trim();
      if (text) {
        out.push({ id: candidate.id, level: clampHeadingLevel(props.level), text });
      }
    }
    if (Array.isArray(candidate.children) && candidate.children.length > 0) {
      collectHeadings(candidate.children, out);
    }
  }
}

/**
 * Derive a live, pure table-of-contents list from document blocks.
 * Tracks nesting depth monotonically (handles skipped heading levels) and marks duplicate titles.
 */
export function extractDocumentHeadings(blocks: readonly unknown[]): TocHeadingEntry[] {
  const raw: RawHeading[] = [];
  collectHeadings(blocks, raw);
  const stack: number[] = [];
  const counts = new Map<string, number>();
  const entries: TocHeadingEntry[] = [];
  for (const heading of raw) {
    while (stack.length > 0 && stack[stack.length - 1] >= heading.level) {
      stack.pop();
    }
    const depth = stack.length;
    stack.push(heading.level);
    const seen = counts.get(heading.text) ?? 0;
    counts.set(heading.text, seen + 1);
    entries.push({
      id: heading.id,
      level: heading.level,
      text: heading.text,
      depth,
      duplicateIndex: seen,
    });
  }
  return entries;
}

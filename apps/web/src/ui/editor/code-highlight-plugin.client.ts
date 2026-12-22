import { createExtension } from "@blocknote/core";
import { normalizeCodeLanguage } from "@/application/pages/code-languages";
import type { CodeTokenRange, CodeTokenType } from "@/ui/editor/code-highlight-engine";

type TokenizerFn = (code: string, language: string) => CodeTokenRange[];
type EditorRangeMap = Record<CodeTokenType, Range[]>;

const TOKEN_TYPES: readonly CodeTokenType[] = [
  "comment",
  "string",
  "keyword",
  "number",
  "property",
  "tag",
  "operator",
];

const HIGHLIGHT_NAMES: Record<CodeTokenType, string> = {
  comment: "veylo-code-comment",
  string: "veylo-code-string",
  keyword: "veylo-code-keyword",
  number: "veylo-code-number",
  property: "veylo-code-property",
  tag: "veylo-code-tag",
  operator: "veylo-code-operator",
};

const MAX_CACHE_ENTRIES = 200;

let cachedTokenizer: TokenizerFn | null = null;
let loadingPromise: Promise<void> | null = null;
const tokenCache = new Map<string, CodeTokenRange[]>();
const registries = new Set<EditorRangeMap>();

function supportsCssHighlights(): boolean {
  return typeof CSS !== "undefined" && "highlights" in CSS && typeof Highlight !== "undefined";
}

function emptyRangeMap(): EditorRangeMap {
  return {
    comment: [],
    string: [],
    keyword: [],
    number: [],
    property: [],
    tag: [],
    operator: [],
  };
}

function flushHighlights(): void {
  if (!supportsCssHighlights()) return;
  for (const type of TOKEN_TYPES) {
    const name = HIGHLIGHT_NAMES[type];
    const highlight = new Highlight();
    highlight.priority = 0;
    for (const registry of registries) {
      for (const range of registry[type]) highlight.add(range);
    }
    if (highlight.size === 0) CSS.highlights.delete(name);
    else CSS.highlights.set(name, highlight);
  }
}

function getTokens(tokenizer: TokenizerFn, code: string, language: string): CodeTokenRange[] {
  const key = `${language}\u0000${code}`;
  const hit = tokenCache.get(key);
  if (hit) return hit;
  const computed = tokenizer(code, language);
  if (tokenCache.size >= MAX_CACHE_ENTRIES) {
    const oldest = tokenCache.keys().next().value;
    if (oldest !== undefined) tokenCache.delete(oldest);
  }
  tokenCache.set(key, computed);
  return computed;
}

function createDomRange(
  domAtPos: (pos: number) => { node: Node; offset: number },
  from: number,
  to: number,
): Range | null {
  try {
    const start = domAtPos(from);
    const end = domAtPos(to);
    const range = document.createRange();
    range.setStart(start.node, start.offset);
    range.setEnd(end.node, end.offset);
    return range;
  } catch {
    return null;
  }
}

type HighlightableDoc = {
  descendants: (
    callback: (
      node: { type: { name: string }; attrs: Record<string, unknown>; textContent: string },
      pos: number,
    ) => boolean,
  ) => void;
};

function hasHighlightableCodeBlock(doc: HighlightableDoc): boolean {
  let found = false;
  doc.descendants((node) => {
    if (found) return false;
    if (
      node.type.name === "codeBlock" &&
      node.textContent.length > 0 &&
      normalizeCodeLanguage(node.attrs.language) !== "text"
    ) {
      found = true;
      return false;
    }
    return true;
  });
  return found;
}

function collectEditorRanges(
  doc: HighlightableDoc,
  domAtPos: (pos: number) => { node: Node; offset: number },
  tokenizer: TokenizerFn,
): EditorRangeMap {
  const next = emptyRangeMap();
  doc.descendants((node, pos) => {
    if (node.type.name !== "codeBlock") return true;
    const language = normalizeCodeLanguage(node.attrs.language);
    if (language === "text" || node.textContent.length === 0) return false;
    const contentStart = pos + 1;
    for (const token of getTokens(tokenizer, node.textContent, language)) {
      const range = createDomRange(domAtPos, contentStart + token.from, contentStart + token.to);
      if (range) next[token.type].push(range);
    }
    return false;
  });
  return next;
}

function ensureTokenizerLoaded(onReady: () => void): void {
  if (cachedTokenizer) {
    onReady();
    return;
  }
  if (loadingPromise) {
    loadingPromise
      .then(() => {
        onReady();
        return;
      })
      .catch(() => {});
    return;
  }
  loadingPromise = import("@/ui/editor/code-highlight-engine")
    .then((mod) => {
      cachedTokenizer = mod.tokenizeCode;
      onReady();
      return;
    })
    .catch(() => {
      loadingPromise = null;
    });
}

/**
 * Zero-dependency CSS Custom Highlight API syntax highlighter for code blocks.
 * Lazy-loads the pure-TS tokenizer only when a non-plain code block exists and
 * performs zero DOM, Yjs/CRDT, or Undo mutations inside the editor.
 */
export const codeHighlightExtension = createExtension(({ editor }) => ({
  key: "veylo-code-highlight",
  mount() {
    if (!supportsCssHighlights()) return;
    let active = true;
    let scheduled = false;
    let registry = emptyRangeMap();
    registries.add(registry);

    const applyRanges = () => {
      if (!active || !cachedTokenizer) return;
      const view = editor.prosemirrorView;
      const next = collectEditorRanges(
        editor.prosemirrorState.doc,
        (pos) => view.domAtPos(pos),
        cachedTokenizer,
      );
      registries.delete(registry);
      registry = next;
      registries.add(registry);
      flushHighlights();
    };

    const sync = () => {
      if (!active) return;
      if (!hasHighlightableCodeBlock(editor.prosemirrorState.doc)) {
        registries.delete(registry);
        registry = emptyRangeMap();
        registries.add(registry);
        flushHighlights();
        return;
      }
      if (cachedTokenizer) applyRanges();
      else ensureTokenizerLoaded(applyRanges);
    };

    const scheduleSync = () => {
      if (!active || scheduled) return;
      scheduled = true;
      queueMicrotask(() => {
        scheduled = false;
        sync();
      });
    };

    sync();
    const unsubscribe = editor.onChange(scheduleSync, true);
    return () => {
      active = false;
      unsubscribe();
      registries.delete(registry);
      flushHighlights();
    };
  },
}))();

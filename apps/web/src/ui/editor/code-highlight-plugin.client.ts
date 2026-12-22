import { createExtension } from "@blocknote/core";
import { reportFrontendException } from "@/application/observability/error-tracking.client";
import { normalizeCodeLanguage } from "@/application/pages/code-languages";
import type { CodeTokenRange, CodeTokenType } from "@/ui/editor/code-highlight-engine";

type TokenizerFn = (code: string, language: string) => CodeTokenRange[];
type EditorRangeMap = Record<CodeTokenType, Range[]>;

type CodeHighlightOptions = {
  loadTokenizer?: () => Promise<{ tokenizeCode: TokenizerFn }>;
  reportError?: typeof reportFrontendException;
  retryCooldownMs?: number;
};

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
const DEFAULT_RETRY_COOLDOWN_MS = 10_000;

const tokenCache = new Map<string, CodeTokenRange[]>();
const registries = new Set<EditorRangeMap>();

const defaultLoadTokenizer = () => import("@/ui/editor/code-highlight-engine");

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

function createTokenizerLoader(options: CodeHighlightOptions) {
  const loadTokenizer = options.loadTokenizer ?? defaultLoadTokenizer;
  const reportError = options.reportError ?? reportFrontendException;
  const retryCooldownMs = options.retryCooldownMs ?? DEFAULT_RETRY_COOLDOWN_MS;
  let cachedTokenizer: TokenizerFn | null = null;
  let loadingPromise: Promise<void> | null = null;
  let nextRetryAt = 0;
  const pendingReadyCallbacks = new Set<() => void>();

  const ensureLoaded = (onReady: () => void): void => {
    if (cachedTokenizer) {
      onReady();
      return;
    }
    if (Date.now() < nextRetryAt) return;
    pendingReadyCallbacks.add(onReady);
    if (loadingPromise) return;
    const onLoadSuccess = (mod: { tokenizeCode: TokenizerFn }) => {
      cachedTokenizer = mod.tokenizeCode;
      loadingPromise = null;
      nextRetryAt = 0;
      const callbacks = Array.from(pendingReadyCallbacks);
      pendingReadyCallbacks.clear();
      for (const callback of callbacks) callback();
    };
    const onLoadFailure = (error: unknown) => {
      loadingPromise = null;
      pendingReadyCallbacks.clear();
      nextRetryAt = Date.now() + retryCooldownMs;
      reportError(error, {
        category: "runtime",
        operation: "app_action",
        screen: "workspace",
        handled: true,
      });
    };
    loadingPromise = loadTokenizer().then(onLoadSuccess, onLoadFailure);
  };

  return {
    getTokenizer: () => cachedTokenizer,
    ensureLoaded,
    cancelCallback: (callback: () => void) => {
      pendingReadyCallbacks.delete(callback);
    },
  };
}

/**
 * Create a zero-dependency CSS Custom Highlight API syntax highlighter extension.
 * Lazy-loads the pure-TS tokenizer only when a non-plain code block exists, shares in-flight
 * loads across mounted editors, reports failures via `reportFrontendException`, and applies a
 * cooldown before retrying failed chunk loads.
 */
export function createCodeHighlightExtension(options: CodeHighlightOptions = {}) {
  const loader = createTokenizerLoader(options);

  return createExtension(({ editor }) => ({
    key: "veylo-code-highlight",
    mount() {
      if (!supportsCssHighlights()) return;
      let active = true;
      let scheduled = false;
      let registry = emptyRangeMap();
      registries.add(registry);

      const applyRanges = () => {
        const tokenizer = loader.getTokenizer();
        if (!active || !tokenizer) return;
        const view = editor.prosemirrorView;
        const next = collectEditorRanges(
          editor.prosemirrorState.doc,
          (pos) => view.domAtPos(pos),
          tokenizer,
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
        if (loader.getTokenizer()) applyRanges();
        else loader.ensureLoaded(applyRanges);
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
        loader.cancelCallback(applyRanges);
        unsubscribe();
        registries.delete(registry);
        flushHighlights();
      };
    },
  }))();
}

export const codeHighlightExtension = createCodeHighlightExtension();

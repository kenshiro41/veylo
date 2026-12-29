import type Temml from "temml";
import { validateMathLatex } from "@/application/pages/math-model";

const MATHML_NS = "http://www.w3.org/1998/Math/MathML";
const MAX_MATH_EXPAND = 200;
const MAX_MATH_SIZE: [number, number] = [20, 200];

const FORBIDDEN_ATTRS = new Set([
  "href",
  "xlink:href",
  "src",
  "srcdoc",
  "action",
  "formaction",
  "poster",
  "background",
  "ping",
]);

const UNSAFE_STYLE_PATTERN = /url\s*\(|expression\s*\(|@import|javascript\s*:/i;

type TemmlModule = typeof Temml;

let loadedTemml: TemmlModule | undefined;
let temmlLoader: Promise<TemmlModule> | undefined;

async function loadTemml(): Promise<TemmlModule> {
  temmlLoader ??= import("temml").then((mod) => {
    loadedTemml = mod.default;
    return loadedTemml;
  });
  return temmlLoader;
}

export type MathRenderResult =
  | { status: "empty" }
  | { status: "ok" }
  | { status: "error"; message: string };

function isAllowedMathElement(element: Element): boolean {
  if (element.namespaceURI === MATHML_NS) return true;
  return element.tagName.toLowerCase() === "span";
}

function sanitizeAttributes(element: Element): void {
  const toRemove: string[] = [];
  for (const attr of Array.from(element.attributes)) {
    const lower = attr.name.toLowerCase();
    if (lower.startsWith("on") || FORBIDDEN_ATTRS.has(lower)) {
      toRemove.push(attr.name);
      continue;
    }
    if (lower === "style" && UNSAFE_STYLE_PATTERN.test(attr.value)) {
      toRemove.push(attr.name);
    }
  }
  for (const name of toRemove) {
    element.removeAttribute(name);
  }
}

/** Post-render DOM sanitizer ensuring only safe MathML/span elements and benign attributes remain. */
export function sanitizeMathContainer(root: HTMLElement): void {
  const stack: Element[] = Array.from(root.children);
  while (stack.length > 0) {
    const current = stack.pop();
    if (!current) continue;
    if (!isAllowedMathElement(current)) {
      current.remove();
      continue;
    }
    sanitizeAttributes(current);
    for (const child of Array.from(current.children)) {
      stack.push(child);
    }
  }
}

function renderFallbackText(container: HTMLElement, text: string): void {
  const code = document.createElement("code");
  code.className = "bn-math-fallback";
  code.textContent = text;
  container.replaceChildren(code);
}

function renderWithTemml(
  temml: TemmlModule,
  container: HTMLElement,
  latex: string,
  displayMode: boolean,
): MathRenderResult {
  const host = document.createElement("span");
  try {
    temml.render(latex, host, {
      displayMode,
      annotate: true,
      trust: false,
      strict: false,
      throwOnError: true,
      maxExpand: MAX_MATH_EXPAND,
      maxSize: MAX_MATH_SIZE,
      macros: {},
    });
  } catch {
    renderFallbackText(container, latex);
    return { status: "error", message: "数式の構文を確認してください" };
  }
  sanitizeMathContainer(host);
  if (host.childNodes.length === 0) {
    renderFallbackText(container, latex);
    return { status: "error", message: "数式を表示できませんでした" };
  }
  container.replaceChildren(...Array.from(host.childNodes));
  return { status: "ok" };
}

function applyValidatedSync(
  container: HTMLElement,
  rawLatex: unknown,
  displayMode: boolean,
): MathRenderResult | { pending: string } {
  const validated = validateMathLatex(rawLatex);
  if (!validated.ok) {
    renderFallbackText(container, validated.latex);
    return { status: "error", message: validated.reason };
  }
  if (validated.empty) {
    container.replaceChildren();
    return { status: "empty" };
  }
  if (loadedTemml) {
    return renderWithTemml(loadedTemml, container, validated.latex, displayMode);
  }
  return { pending: validated.latex };
}

/**
 * Safely render LaTeX into MathML DOM nodes using lazily loaded local Temml.
 * Returns immediately without async flicker once Temml is cached in memory.
 */
export async function renderMathInto(
  container: HTMLElement,
  rawLatex: unknown,
  options: { displayMode: boolean; isStale?: () => boolean },
): Promise<MathRenderResult> {
  if (options.isStale?.()) return { status: "ok" };
  const immediate = applyValidatedSync(container, rawLatex, options.displayMode);
  if (!("pending" in immediate)) return immediate;
  renderFallbackText(container, immediate.pending);
  try {
    const temml = await loadTemml();
    if (options.isStale?.()) return { status: "ok" };
    return renderWithTemml(temml, container, immediate.pending, options.displayMode);
  } catch {
    renderFallbackText(container, immediate.pending);
    return { status: "error", message: "数式エンジンの読み込みに失敗しました" };
  }
}

/** Fire-and-forget local render helper for imperative DOM views and React effects. */
export function scheduleMathRender(
  container: HTMLElement,
  rawLatex: unknown,
  options: {
    displayMode: boolean;
    isStale?: () => boolean;
    onResult?: (result: MathRenderResult) => void;
  },
): void {
  const immediate = applyValidatedSync(container, rawLatex, options.displayMode);
  if (!("pending" in immediate)) {
    options.onResult?.(immediate);
    return;
  }
  renderMathInto(container, rawLatex, {
    displayMode: options.displayMode,
    isStale: options.isStale,
  }).then(
    (result) => {
      if (!options.isStale?.()) options.onResult?.(result);
      return result;
    },
    () => null,
  );
}

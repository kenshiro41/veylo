import {
  GENERIC_RULES,
  type LanguageRules,
  YAML_KEYWORDS,
} from "@/ui/editor/code-highlight-keywords";

export type CodeTokenType =
  | "comment"
  | "string"
  | "keyword"
  | "number"
  | "property"
  | "tag"
  | "operator";

export type CodeTokenRange = {
  from: number;
  to: number;
  type: CodeTokenType;
};

function isIdentStart(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95 || code === 36;
}

function isIdentPart(code: number): boolean {
  return isIdentStart(code) || (code >= 48 && code <= 57);
}

function isDigit(code: number): boolean {
  return code >= 48 && code <= 57;
}

function skipSpaces(text: string, start: number): number {
  let i = start;
  while (i < text.length && (text[i] === " " || text[i] === "\t")) i++;
  return i;
}

function scanQuoted(text: string, start: number, quote: string): number {
  let i = start + 1;
  while (i < text.length) {
    if (text[i] === "\\" && i + 1 < text.length) {
      i += 2;
      continue;
    }
    if (text[i] === quote) return i + 1;
    i++;
  }
  return text.length;
}

function scanLineEnd(text: string, start: number): number {
  const nl = text.indexOf("\n", start);
  return nl === -1 ? text.length : nl;
}

function scanBlockEnd(text: string, start: number, close: string): number {
  const end = text.indexOf(close, start);
  return end === -1 ? text.length : end + close.length;
}

function scanNumber(text: string, start: number): number {
  let i = start;
  while (i < text.length && (isIdentPart(text.charCodeAt(i)) || text[i] === ".")) i++;
  return i;
}

function scanIdentifier(text: string, start: number): number {
  let i = start + 1;
  while (i < text.length && isIdentPart(text.charCodeAt(i))) i++;
  return i;
}

function matchComment(text: string, i: number, rules: LanguageRules): number {
  for (const prefix of rules.lineComment) {
    if (text.startsWith(prefix, i)) return scanLineEnd(text, i + prefix.length);
  }
  if (rules.blockComment && text.startsWith(rules.blockComment[0], i)) {
    return scanBlockEnd(text, i + rules.blockComment[0].length, rules.blockComment[1]);
  }
  return i;
}

function classifyWord(word: string, rules: LanguageRules, nextChar: string): CodeTokenType | null {
  const key = rules.caseInsensitiveKeywords ? word.toLowerCase() : word;
  if (rules.keywords.has(key)) return "keyword";
  if (nextChar === ":") return "property";
  return null;
}

function scanGenericToken(
  text: string,
  i: number,
  config: { rules: LanguageRules; isJson: boolean },
  tokens: CodeTokenRange[],
): number {
  const { rules, isJson } = config;
  const ch = text[i];
  const commentEnd = matchComment(text, i, rules);
  if (commentEnd > i) {
    tokens.push({ from: i, to: commentEnd, type: "comment" });
    return commentEnd;
  }
  if (rules.strings.includes(ch)) {
    const end = scanQuoted(text, i, ch);
    const isProp = isJson && text[skipSpaces(text, end)] === ":";
    tokens.push({ from: i, to: end, type: isProp ? "property" : "string" });
    return end;
  }
  const code = text.charCodeAt(i);
  if (isDigit(code)) {
    const end = scanNumber(text, i);
    tokens.push({ from: i, to: end, type: "number" });
    return end;
  }
  if (isIdentStart(code)) {
    const end = scanIdentifier(text, i);
    const type = classifyWord(text.slice(i, end), rules, text[skipSpaces(text, end)] ?? "");
    if (type) tokens.push({ from: i, to: end, type });
    return end;
  }
  if ("=+-*/%<>!&|?:".includes(ch)) {
    tokens.push({ from: i, to: i + 1, type: "operator" });
  }
  return i + 1;
}

function scanGeneric(text: string, rules: LanguageRules, isJson: boolean): CodeTokenRange[] {
  const tokens: CodeTokenRange[] = [];
  const config = { rules, isJson };
  let i = 0;
  while (i < text.length) {
    i = scanGenericToken(text, i, config, tokens);
  }
  return tokens;
}

function scanHtmlTag(text: string, start: number, tokens: CodeTokenRange[]): number {
  let i = start + 1;
  if (text[i] === "/" || text[i] === "!") i++;
  const nameStart = i;
  while (i < text.length && /[A-Za-z0-9:_-]/.test(text[i])) i++;
  if (i > nameStart) tokens.push({ from: start, to: i, type: "tag" });
  while (i < text.length && text[i] !== ">") {
    if (text[i] === '"' || text[i] === "'") {
      const end = scanQuoted(text, i, text[i]);
      tokens.push({ from: i, to: end, type: "string" });
      i = end;
      continue;
    }
    if (/[A-Za-z_-]/.test(text[i])) {
      const attrStart = i;
      while (i < text.length && /[A-Za-z0-9:_-]/.test(text[i])) i++;
      tokens.push({ from: attrStart, to: i, type: "property" });
      continue;
    }
    i++;
  }
  if (text[i] === ">") {
    tokens.push({ from: i, to: i + 1, type: "tag" });
    return i + 1;
  }
  return i;
}

function scanHtml(text: string): CodeTokenRange[] {
  const tokens: CodeTokenRange[] = [];
  let i = 0;
  while (i < text.length) {
    if (text.startsWith("<!--", i)) {
      const end = scanBlockEnd(text, i + 4, "-->");
      tokens.push({ from: i, to: end, type: "comment" });
      i = end;
      continue;
    }
    if (text[i] !== "<") {
      i++;
      continue;
    }
    const next = scanHtmlTag(text, i, tokens);
    i = next > i ? next : i + 1;
  }
  return tokens;
}

function scanCssAtom(
  text: string,
  start: number,
  inBlock: boolean,
  tokens: CodeTokenRange[],
): number {
  const ch = text[start];
  if (ch === "@" && /[A-Za-z-]/.test(text[start + 1] ?? "")) {
    let i = start + 1;
    while (i < text.length && /[A-Za-z0-9-]/.test(text[i])) i++;
    tokens.push({ from: start, to: i, type: "keyword" });
    return i;
  }
  if (isDigit(text.charCodeAt(start))) {
    const end = scanNumber(text, start);
    tokens.push({ from: start, to: end, type: "number" });
    return end;
  }
  if (/[A-Za-z_-]/.test(ch)) {
    let i = start + 1;
    while (i < text.length && /[A-Za-z0-9_-]/.test(text[i])) i++;
    if (inBlock && text[skipSpaces(text, i)] === ":") {
      tokens.push({ from: start, to: i, type: "property" });
    } else if (!inBlock) {
      tokens.push({ from: start, to: i, type: "tag" });
    }
    return i;
  }
  return start;
}

function scanCss(text: string): CodeTokenRange[] {
  const tokens: CodeTokenRange[] = [];
  let i = 0;
  let blockDepth = 0;
  while (i < text.length) {
    const ch = text[i];
    if (text.startsWith("/*", i)) {
      const end = scanBlockEnd(text, i + 2, "*/");
      tokens.push({ from: i, to: end, type: "comment" });
      i = end;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const end = scanQuoted(text, i, ch);
      tokens.push({ from: i, to: end, type: "string" });
      i = end;
      continue;
    }
    if (ch === "{") {
      blockDepth += 1;
      i++;
      continue;
    }
    if (ch === "}") {
      blockDepth = Math.max(0, blockDepth - 1);
      i++;
      continue;
    }
    const next = scanCssAtom(text, i, blockDepth > 0, tokens);
    i = next > i ? next : i + 1;
  }
  return tokens;
}

function scanYamlLine(text: string, start: number, end: number, tokens: CodeTokenRange[]): void {
  const first = skipSpaces(text, start);
  if (first >= end) return;
  if (text[first] === "#") {
    tokens.push({ from: first, to: end, type: "comment" });
    return;
  }
  const colon = text.indexOf(":", first);
  if (colon === -1 || colon >= end) return;
  tokens.push({ from: first, to: colon, type: "property" });
  const valueStart = skipSpaces(text, colon + 1);
  const value = text.slice(valueStart, end).trim();
  if (!value) return;
  if (value.startsWith('"') || value.startsWith("'")) {
    tokens.push({ from: valueStart, to: valueStart + value.length, type: "string" });
  } else if (YAML_KEYWORDS.has(value.toLowerCase())) {
    tokens.push({ from: valueStart, to: valueStart + value.length, type: "keyword" });
  } else if (/^-?\d/.test(value)) {
    tokens.push({ from: valueStart, to: valueStart + value.length, type: "number" });
  }
}

function scanYaml(text: string): CodeTokenRange[] {
  const tokens: CodeTokenRange[] = [];
  let lineStart = 0;
  while (lineStart < text.length) {
    const lineEnd = scanLineEnd(text, lineStart);
    scanYamlLine(text, lineStart, lineEnd, tokens);
    lineStart = lineEnd + 1;
  }
  return tokens;
}

function scanMarkdownInline(
  text: string,
  start: number,
  end: number,
  tokens: CodeTokenRange[],
): void {
  let i = start;
  while (i < end) {
    if (text[i] === "`") {
      const close = text.indexOf("`", i + 1);
      if (close !== -1 && close < end) {
        tokens.push({ from: i, to: close + 1, type: "string" });
        i = close + 1;
        continue;
      }
    }
    i++;
  }
}

function scanMarkdown(text: string): CodeTokenRange[] {
  const tokens: CodeTokenRange[] = [];
  let lineStart = 0;
  while (lineStart < text.length) {
    const lineEnd = scanLineEnd(text, lineStart);
    const first = skipSpaces(text, lineStart);
    if (text[first] === "#") {
      tokens.push({ from: first, to: lineEnd, type: "keyword" });
    } else if (text[first] === ">") {
      tokens.push({ from: first, to: lineEnd, type: "comment" });
    } else {
      scanMarkdownInline(text, lineStart, lineEnd, tokens);
    }
    lineStart = lineEnd + 1;
  }
  return tokens;
}

/**
 * Pure, linear-time local tokenizer producing sorted non-overlapping token ranges.
 * Returns an empty list for plain text or unknown languages.
 */
export function tokenizeCode(code: string, language: string): CodeTokenRange[] {
  if (!code || language === "text") return [];
  if (language === "html") return scanHtml(code);
  if (language === "css") return scanCss(code);
  if (language === "yaml") return scanYaml(code);
  if (language === "markdown") return scanMarkdown(code);
  if (!Object.hasOwn(GENERIC_RULES, language)) return [];
  return scanGeneric(code, GENERIC_RULES[language], language === "json");
}

export type CodeLanguageDefinition = {
  id: string;
  name: string;
  aliases: readonly string[];
};

const CODE_LANGUAGE_DEFINITIONS: readonly CodeLanguageDefinition[] = [
  {
    id: "text",
    name: "プレーンテキスト",
    aliases: ["plain", "plaintext", "txt", "テキスト", "プレーン"],
  },
  { id: "typescript", name: "TypeScript", aliases: ["ts", "タイプスクリプト"] },
  { id: "javascript", name: "JavaScript", aliases: ["js", "mjs", "cjs", "ジャバスクリプト"] },
  { id: "tsx", name: "TSX", aliases: ["react-ts", "typescript-react"] },
  { id: "jsx", name: "JSX", aliases: ["react", "javascript-react"] },
  { id: "json", name: "JSON", aliases: ["jsonc", "ジェイソン"] },
  { id: "html", name: "HTML", aliases: ["htm", "xml", "svg", "マークアップ"] },
  { id: "css", name: "CSS", aliases: ["scss", "sass", "スタイル"] },
  { id: "sql", name: "SQL", aliases: ["sqlite", "postgres", "postgresql", "mysql", "クエリ"] },
  { id: "bash", name: "Bash", aliases: ["sh", "shell", "zsh", "terminal", "シェル"] },
  { id: "python", name: "Python", aliases: ["py", "パイソン"] },
  { id: "rust", name: "Rust", aliases: ["rs", "ラスト"] },
  { id: "go", name: "Go", aliases: ["golang", "ゴー"] },
  { id: "yaml", name: "YAML", aliases: ["yml", "ヤムル"] },
  { id: "markdown", name: "Markdown", aliases: ["md", "マークダウン"] },
];

function normalizeQuery(value: string): string {
  return value
    .normalize("NFKC")
    .toLowerCase()
    .replaceAll(/[\u30a1-\u30f6]/gu, (char) => String.fromCharCode(char.charCodeAt(0) - 0x60))
    .replaceAll(/\s+/gu, " ")
    .trim();
}

const aliasToId = new Map<string, string>();
const labelById = new Map<string, string>();

for (const lang of CODE_LANGUAGE_DEFINITIONS) {
  aliasToId.set(normalizeQuery(lang.id), lang.id);
  aliasToId.set(normalizeQuery(lang.name), lang.id);
  labelById.set(lang.id, lang.name);
  for (const alias of lang.aliases) {
    aliasToId.set(normalizeQuery(alias), lang.id);
  }
}

export const SUPPORTED_CODE_LANGUAGES: Record<string, { name: string; aliases?: string[] }> =
  Object.fromEntries(
    CODE_LANGUAGE_DEFINITIONS.map((lang) => [
      lang.id,
      { name: lang.name, aliases: [...lang.aliases] },
    ]),
  );

/** Resolve persisted or typed language identifiers/aliases to a canonical ID when known. */
export function resolveCodeLanguage(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  return aliasToId.get(normalizeQuery(value));
}

/** Normalize persisted or typed language identifiers/aliases to canonical IDs. */
export function normalizeCodeLanguage(value: unknown): string {
  return resolveCodeLanguage(value) ?? "text";
}

/** Display name for a code language ID or alias. */
export function getCodeLanguageLabel(language: unknown): string {
  const id = normalizeCodeLanguage(language);
  return labelById.get(id) ?? "プレーンテキスト";
}

/** Filter code languages by normalized ID, label, or English/Japanese alias. */
export function filterCodeLanguages(query: string): CodeLanguageDefinition[] {
  const normalized = normalizeQuery(query);
  if (!normalized) return [...CODE_LANGUAGE_DEFINITIONS];
  return CODE_LANGUAGE_DEFINITIONS.filter((lang) => {
    if (normalizeQuery(lang.id).includes(normalized)) return true;
    if (normalizeQuery(lang.name).includes(normalized)) return true;
    return lang.aliases.some((alias) => normalizeQuery(alias).includes(normalized));
  });
}

import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { turnstileOrigin } from "@veylo/shared/turnstile";
import { renderServiceWorkerBody } from "./pwa-sw";

const PRECACHE_EXTENSION = /\.(js|css|woff2)$/;
const STATIC_SHELL_ASSETS = ["/icon.svg", "/manifest.webmanifest"] as const;
const REQUIRED_EMOJI_LOCALES = new Set(["ja", "en"]);
const MAX_OPTIONAL_CACHE_ENTRIES = 8;
const EMOJI_DATA_CHUNK_PATTERN = /^\/assets\/emoji-data(?:-[^/]+)?\.js$/u;
const EMOJI_LOCALE_ENTRY_PATTERN =
  /["']?([a-z]{2}(?:-[a-z0-9]+)?)["']?\s*:\s*\(\)\s*=>[^{};]{0,40}?import\(\s*["'`]\.\/([^"'`]+\.js)["'`]\s*\)/giu;
const GENERATION_META_PATTERN =
  /<meta\s+name="veylo-generation"\s+content="([0-9a-f]{16})"\s*\/?>/giu;
const INLINE_SCRIPT_PATTERN = /<script\b[^>]*>([\s\S]*?)<\/script>/giu;
const SHELL_ASSET_REF_PATTERN = /\b(?:src|href)=["'](\/assets\/[^"'?#]+)["']/giu;

export function posthogConnectOrigin(host?: string) {
  if (!host) return "";
  try {
    const parsed = new URL(host);
    return parsed.protocol === "https:" ? ` ${parsed.origin}` : "";
  } catch {
    return "";
  }
}

function stripGenerationMeta(html: string): string {
  return html.replaceAll(GENERATION_META_PATTERN, "");
}

function readGenerationMeta(html: string): string | null {
  GENERATION_META_PATTERN.lastIndex = 0;
  const match = GENERATION_META_PATTERN.exec(html);
  GENERATION_META_PATTERN.lastIndex = 0;
  return match?.[1]?.toLowerCase() ?? null;
}

function extractInlineScriptHashes(html: string): string[] {
  return [...html.matchAll(INLINE_SCRIPT_PATTERN)]
    .filter((match) => match[1])
    .map((match) => createHash("sha256").update(match[1]).digest("base64"));
}

function extractShellAssets(html: string): string[] {
  const assets = new Set<string>();
  for (const match of html.matchAll(SHELL_ASSET_REF_PATTERN)) {
    if (match[1]) assets.add(match[1]);
  }
  return [...assets].toSorted();
}

export function prerenderHeaders(html: string, origin: string, posthogHost?: string) {
  // Static HTML needs hashes: a build-time nonce would be reused for every visitor.
  const hashes = extractInlineScriptHashes(html).map((digest) => `'sha256-${digest}'`);
  const posthogOrigin = posthogConnectOrigin(posthogHost);
  return `/*
  Content-Security-Policy: default-src 'self'; script-src 'self' ${hashes.join(" ")}; frame-src ${turnstileOrigin(origin)}; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; media-src 'self' blob:; font-src 'self'; connect-src 'self' ${new URL(origin).origin.replace(/^http/, "ws")}${posthogOrigin}; worker-src 'self' blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'
  X-Content-Type-Options: nosniff
  Referrer-Policy: no-referrer
  X-Frame-Options: DENY
  Permissions-Policy: camera=(self), microphone=(), geolocation=()
  Strict-Transport-Security: max-age=31536000; includeSubDomains
  Cache-Control: no-cache
/s/*
  ! Cache-Control
  Cache-Control: no-store
  X-Robots-Tag: noindex, nofollow, noarchive
/assets/*
  ! Cache-Control
  Cache-Control: public, max-age=31536000, immutable
`;
}

function collectPrecacheFiles(clientDir: string, relativeDir = ""): string[] {
  const dir = relativeDir ? join(clientDir, relativeDir) : clientDir;
  const collected: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const rel = relativeDir ? `${relativeDir}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      collected.push(...collectPrecacheFiles(clientDir, rel));
    } else if (entry.isFile() && rel !== "sw.js" && PRECACHE_EXTENSION.test(rel)) {
      collected.push(`/${rel}`);
    }
  }
  return collected;
}

function updateContentHash(
  hash: ReturnType<typeof createHash>,
  path: string,
  content: Buffer | string,
) {
  const bytes = typeof content === "string" ? Buffer.from(content) : content;
  hash.update(`${path}\0${bytes.byteLength}\0`);
  hash.update(bytes);
}

function readEmojiOptionalCandidates(clientDir: string, assetFiles: readonly string[]) {
  const emojiChunks = new Set<string>();
  const candidates = new Set<string>();
  for (const file of assetFiles) {
    if (!EMOJI_DATA_CHUNK_PATTERN.test(file)) continue;
    emojiChunks.add(file);
    const source = readFileSync(join(clientDir, file.slice(1)), "utf8");
    for (const match of source.matchAll(EMOJI_LOCALE_ENTRY_PATTERN)) {
      const locale = match[1].toLowerCase();
      const target = match[2];
      if (!locale || !target || REQUIRED_EMOJI_LOCALES.has(locale)) continue;
      const assetPath = `/assets/${target}`;
      if (assetFiles.includes(assetPath)) candidates.add(assetPath);
    }
  }
  return { emojiChunks, candidates };
}

function isReferencedOutside(
  clientDir: string,
  assetFiles: readonly string[],
  excluded: ReadonlySet<string>,
  basename: string,
): boolean {
  for (const file of assetFiles) {
    if (!file.endsWith(".js") || excluded.has(file)) continue;
    const source = readFileSync(join(clientDir, file.slice(1)), "utf8");
    if (source.includes(basename)) return true;
  }
  return false;
}

/** Split emoji locale chunks (except ja/en) imported exclusively by emoji-data into optional assets. */
export function partitionPrecacheAssets(
  clientDir: string,
  assetFiles: readonly string[],
): { required: string[]; optional: string[] } {
  const { emojiChunks, candidates } = readEmojiOptionalCandidates(clientDir, assetFiles);
  if (candidates.size === 0) {
    return { required: [...assetFiles].toSorted(), optional: [] };
  }
  const optional = new Set<string>();
  for (const candidate of candidates) {
    const basename = candidate.slice("/assets/".length);
    if (!isReferencedOutside(clientDir, assetFiles, emojiChunks, basename)) {
      optional.add(candidate);
    }
  }
  const required = assetFiles.filter((file) => !optional.has(file)).toSorted();
  return { required, optional: [...optional].toSorted() };
}

interface BuildSnapshot {
  files: string[];
  optionalFiles: string[];
  version: string;
  assetHashes: Record<string, string>;
  htmlHash: string;
  shellAssets: string[];
  inlineScriptHashes: string[];
  metaGeneration: string | null;
}

function collectBuildSnapshot(clientDir: string, html: string): BuildSnapshot {
  const allFiles = [
    ...new Set([...collectPrecacheFiles(clientDir), ...STATIC_SHELL_ASSETS]),
  ].toSorted();
  const { required, optional } = partitionPrecacheAssets(clientDir, allFiles);
  const hash = createHash("sha256");
  updateContentHash(hash, "/", stripGenerationMeta(html));
  const assetHashes: Record<string, string> = {};
  for (const file of allFiles) {
    const bytes = readFileSync(join(clientDir, file.slice(1)));
    updateContentHash(hash, file, bytes);
    assetHashes[file] = createHash("sha256").update(bytes).digest("base64");
  }
  const version = hash.digest("hex").slice(0, 16);
  return {
    files: required,
    optionalFiles: optional,
    version,
    assetHashes,
    htmlHash: createHash("sha256").update(html).digest("base64"),
    shellAssets: extractShellAssets(html),
    inlineScriptHashes: extractInlineScriptHashes(html),
    metaGeneration: readGenerationMeta(html),
  };
}

export function stampShellHtml(
  clientDir: string,
  html: string,
): { html: string; generation: string } {
  const { version } = collectBuildSnapshot(clientDir, html);
  const stripped = stripGenerationMeta(html);
  const metaTag = `<meta name="veylo-generation" content="${version}">`;
  if (/<\/head>/iu.test(stripped)) {
    return {
      html: stripped.replace(/<\/head>/iu, `${metaTag}</head>`),
      generation: version,
    };
  }
  if (/<head\b[^>]*>/iu.test(stripped)) {
    return {
      html: stripped.replace(/<head\b[^>]*>/iu, (match) => `${match}${metaTag}`),
      generation: version,
    };
  }
  return { html: `${metaTag}${stripped}`, generation: version };
}

export function shellAssetPath(generation: string): string {
  return `/assets/shell-${generation}.txt`;
}

export function writeShellAsset(clientDir: string, html: string, generation: string): string {
  const assetPath = shellAssetPath(generation);
  const fullPath = join(clientDir, assetPath.slice(1));
  mkdirSync(dirname(fullPath), { recursive: true });
  writeFileSync(fullPath, html);
  return assetPath;
}

export function renderServiceWorker(clientDir: string, html: string) {
  const snapshot = collectBuildSnapshot(clientDir, html);
  return `
const CACHE = 'veylo-shell-${snapshot.version}';
const GENERATION = '${snapshot.version}';
const SHELL_ASSET_PATH = ${JSON.stringify(shellAssetPath(snapshot.version))};
const CACHE_PREFIX = 'veylo-shell-';
const STAGING_PREFIX = 'veylo-shell-staging-';
const ASSETS = ${JSON.stringify(snapshot.files)};
const ASSET_SET = new Set(ASSETS);
const OPTIONAL_ASSETS = ${JSON.stringify(snapshot.optionalFiles)};
const OPTIONAL_ASSET_SET = new Set(OPTIONAL_ASSETS);
const MAX_OPTIONAL_CACHE_ENTRIES = ${MAX_OPTIONAL_CACHE_ENTRIES};
const ASSET_HASHES = ${JSON.stringify(snapshot.assetHashes)};
const SHELL_ASSETS = ${JSON.stringify(snapshot.shellAssets)};
const INLINE_SCRIPT_HASHES = ${JSON.stringify(snapshot.inlineScriptHashes)};
const EXPECTED_META_GENERATION = ${JSON.stringify(snapshot.metaGeneration)};
const HTML_HASH = ${JSON.stringify(snapshot.htmlHash)};
const MAX_RETAINED_UNKNOWN_CACHES = 3;
const HARD_MAX_CACHES = 6;
${renderServiceWorkerBody()}
`;
}

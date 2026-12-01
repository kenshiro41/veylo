import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const PRECACHE_EXTENSION = /\.(js|css|woff2)$/;
const STATIC_SHELL_ASSETS = ["/icon.svg", "/manifest.webmanifest"] as const;

export function posthogConnectOrigin(host?: string) {
  if (!host) return "";
  try {
    const parsed = new URL(host);
    return parsed.protocol === "https:" ? ` ${parsed.origin}` : "";
  } catch {
    return "";
  }
}

export function prerenderHeaders(html: string, origin: string, posthogHost?: string) {
  // Static HTML needs hashes: a build-time nonce would be reused for every visitor.
  const hashes = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)]
    .filter((match) => match[1])
    .map((match) => `'sha256-${createHash("sha256").update(match[1]).digest("base64")}'`);
  const posthogOrigin = posthogConnectOrigin(posthogHost);
  return `/*
  Content-Security-Policy: default-src 'self'; script-src 'self' https://challenges.cloudflare.com/turnstile/v0/api.js ${hashes.join(" ")}; frame-src https://challenges.cloudflare.com; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; media-src 'self' blob:; font-src 'self'; connect-src 'self' ${new URL(origin).origin.replace(/^http/, "ws")}${posthogOrigin}; worker-src 'self' blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'
  X-Content-Type-Options: nosniff
  Referrer-Policy: no-referrer
  X-Frame-Options: DENY
  Permissions-Policy: camera=(self), microphone=(), geolocation=()
  Strict-Transport-Security: max-age=31536000; includeSubDomains
  Cache-Control: no-cache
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

export function renderServiceWorker(clientDir: string, html: string) {
  const files = [
    ...new Set([...collectPrecacheFiles(clientDir), ...STATIC_SHELL_ASSETS]),
  ].toSorted();
  const hash = createHash("sha256");
  updateContentHash(hash, "/", html);
  for (const file of files) {
    updateContentHash(hash, file, readFileSync(join(clientDir, file.slice(1))));
  }
  const version = hash.digest("hex").slice(0, 16);
  return `
const CACHE = 'veylo-shell-${version}';
const ASSETS = ${JSON.stringify(files)};
self.addEventListener('install', event => event.waitUntil((async () => {
  const cache = await caches.open(CACHE);
  await cache.addAll([...ASSETS, new Request('/', {cache: 'reload'})]);
})()));
self.addEventListener('activate', event => event.waitUntil((async () => {
  for (const name of await caches.keys()) if (name.startsWith('veylo-shell-') && name !== CACHE) await caches.delete(name);
  await self.clients.claim();
})()));
self.addEventListener('fetch', event => {
  const url = new URL(event.request.url);
  if (event.request.method !== 'GET' || url.origin !== self.location.origin || url.pathname === '/api' || url.pathname.startsWith('/api/')) return;
  // An approval URL must never boot the generic cached application shell.
  if (url.pathname === '/device-approval') return;
  if (event.request.mode === 'navigate') {
    event.respondWith(fetch(event.request).catch(async () => (await (await caches.open(CACHE)).match('/', {ignoreVary: true})) ?? Response.error()));
  } else if (ASSETS.includes(url.pathname)) {
    event.respondWith(caches.open(CACHE).then(async cache => await cache.match(url.pathname, {ignoreVary: true}) || fetch(event.request)));
  }
});
`;
}

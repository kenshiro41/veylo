import { type Plugin } from "vite";
import { createHash } from "node:crypto";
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
  Content-Security-Policy: default-src 'self'; script-src 'self' https://challenges.cloudflare.com/turnstile/v0/api.js ${hashes.join(" ")} 'wasm-unsafe-eval'; frame-src https://challenges.cloudflare.com; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; media-src 'self' blob:; font-src 'self'; connect-src 'self' ${new URL(origin).origin.replace(/^http/, "ws")}${posthogOrigin}; worker-src 'self' blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'
  X-Content-Type-Options: nosniff
  Referrer-Policy: no-referrer
  X-Frame-Options: DENY
  Permissions-Policy: camera=(), microphone=(), geolocation=()
  Strict-Transport-Security: max-age=31536000; includeSubDomains
/
  Cache-Control: no-cache
/index.html
  Cache-Control: no-cache
/sw.js
  Cache-Control: no-cache
/assets/*
  Cache-Control: public, max-age=31536000, immutable
`;
}
export function pwa(): Plugin {
  return {
    name: "veylo-offline-shell",
    generateBundle: {
      order: "post",
      handler(_options, bundle) {
        if (this.environment.name !== "client") return;
        const files = [
          ...Object.keys(bundle)
            .filter((f) => /\.(js|css|woff2)$/.test(f))
            .map((f) => `/${f}`),
          "/icon.svg",
          "/manifest.webmanifest",
        ].toSorted();
        const version = createHash("sha256")
          .update(JSON.stringify(files))
          .digest("hex")
          .slice(0, 16);
        this.emitFile({
          type: "asset",
          fileName: "sw.js",
          source: `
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
  if (event.request.mode === 'navigate') {
    event.respondWith(fetch(event.request).catch(async () => (await caches.open(CACHE)).match('/')));
  } else if (ASSETS.includes(url.pathname)) {
    event.respondWith(caches.open(CACHE).then(async cache => await cache.match(url.pathname, {ignoreVary: true}) || fetch(event.request)));
  }
});
`,
        });
      },
    },
  };
}

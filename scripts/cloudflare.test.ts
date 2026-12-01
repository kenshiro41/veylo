import { requireValue } from "../tests/fixtures/required";
import { Buffer } from "node:buffer";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { expect, test } from "bun:test";
import { posthogConnectOrigin, prerenderHeaders, renderServiceWorker } from "../apps/web/pwa";

function parseHeadersBlocks(headers: string) {
  const blocks = new Map<string, string[]>();
  let currentPath: string | null = null;
  for (const line of headers.split("\n")) {
    if (!line.trim()) continue;
    if (!line.startsWith(" ")) {
      currentPath = line.trim();
      blocks.set(currentPath, []);
    } else if (currentPath) {
      blocks.get(currentPath)?.push(line.trim());
    }
  }
  return blocks;
}

function extractCacheName(swSource: string) {
  const match = swSource.match(/const CACHE = '(veylo-shell-[0-9a-f]{16})';/);
  return requireValue(match?.[1]);
}

test("static CSP authorizes the exact inline scripts, including whitespace and Unicode", async () => {
  const scripts = ["\nwindow.ready = '準備完了';\n", "window.second = true;"];
  const html = scripts.map((script) => `<script nonce="build-nonce">${script}</script>`).join("");
  const headers = prerenderHeaders(html, "https://vault.example.org");
  for (const script of scripts) {
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(script));
    expect(headers).toContain(`'sha256-${Buffer.from(digest).toString("base64")}'`);
  }
  expect(headers).not.toContain("build-nonce");
  const scriptPolicy = requireValue(headers.split(";").find((part) => part.includes("script-src")));
  expect(scriptPolicy).not.toContain("'unsafe-inline'");
  expect(scriptPolicy).not.toContain("'unsafe-eval'");
  expect(scriptPolicy).not.toContain("'wasm-unsafe-eval'");
  expect(headers).toContain("frame-ancestors 'none'");
  expect(headers).toContain("connect-src 'self' wss://vault.example.org;");
  expect(headers).toContain(
    "script-src 'self' https://challenges.cloudflare.com/turnstile/v0/api.js ",
  );
  expect(headers).toContain("frame-src https://challenges.cloudflare.com;");
});

test("external scripts and empty script tags need no inline hash", () => {
  const headers = prerenderHeaders(
    '<script src="/assets/app.js"></script><script></script>',
    "https://vault.example.org",
  );
  expect(headers).not.toContain("sha256-");
  expect(headers).toContain("script-src 'self'");
});

test("static headers apply Cache-Control: no-cache to SPA deep links while preserving immutable /assets/* caching", () => {
  const headers = prerenderHeaders(
    '<script src="/assets/app.js"></script>',
    "https://vault.example.org",
  );
  const blocks = parseHeadersBlocks(headers);
  const paths = [...blocks.keys()];
  expect(paths.indexOf("/*")).toBeGreaterThanOrEqual(0);
  expect(paths.indexOf("/assets/*")).toBeGreaterThan(paths.indexOf("/*"));
  expect(blocks.get("/*")).toContain("Cache-Control: no-cache");
  expect(blocks.get("/assets/*")).toEqual([
    "! Cache-Control",
    "Cache-Control: public, max-age=31536000, immutable",
  ]);
});

test("static CSP permits only valid HTTPS PostHog ingestion origins in connect-src without changing script-src", () => {
  const headers = prerenderHeaders(
    '<script src="/assets/app.js"></script>',
    "https://vault.example.org",
    "https://us.i.posthog.com/i/v0/e/",
  );
  expect(headers).toContain("connect-src 'self' wss://vault.example.org https://us.i.posthog.com;");
  const scriptPolicy = requireValue(headers.split(";").find((part) => part.includes("script-src")));
  expect(scriptPolicy).not.toContain("posthog.com");
  expect(posthogConnectOrigin("http://insecure.example.org")).toBe("");
  expect(posthogConnectOrigin("://invalid")).toBe("");
});

test("service worker version updates when index.html, manifest.webmanifest, icon.svg, or asset contents change", async () => {
  const dir = await mkdtemp(join(tmpdir(), "veylo-pwa-"));
  try {
    await mkdir(join(dir, "assets"), { recursive: true });
    await writeFile(join(dir, "assets/app.js"), "console.log('v1');");
    await writeFile(join(dir, "assets/style.css"), "body{color:black}");
    await writeFile(join(dir, "assets/font.woff2"), Buffer.from([0, 1, 2, 3]));
    await writeFile(join(dir, "icon.svg"), "<svg>v1</svg>");
    await writeFile(join(dir, "manifest.webmanifest"), '{"name":"Veylo"}');
    await writeFile(join(dir, "sw.js"), "// stale previous sw");

    const baseHtml = "<!doctype html><html><body>v1</body></html>";
    const baseSw = renderServiceWorker(dir, baseHtml);
    const baseVersion = extractCacheName(baseSw);

    expect(baseSw).toContain(
      'const ASSETS = ["/assets/app.js","/assets/font.woff2","/assets/style.css","/icon.svg","/manifest.webmanifest"];',
    );
    expect(baseSw).not.toContain('"/sw.js"');
    expect(extractCacheName(renderServiceWorker(dir, baseHtml))).toBe(baseVersion);

    const htmlUpdatedVersion = extractCacheName(
      renderServiceWorker(dir, "<!doctype html><html><body>v2</body></html>"),
    );
    expect(htmlUpdatedVersion).not.toBe(baseVersion);

    await writeFile(join(dir, "manifest.webmanifest"), '{"name":"Veylo Updated"}');
    const manifestUpdatedVersion = extractCacheName(renderServiceWorker(dir, baseHtml));
    expect(manifestUpdatedVersion).not.toBe(baseVersion);

    await writeFile(join(dir, "icon.svg"), "<svg>v2</svg>");
    const iconUpdatedVersion = extractCacheName(renderServiceWorker(dir, baseHtml));
    expect(iconUpdatedVersion).not.toBe(manifestUpdatedVersion);

    await writeFile(join(dir, "assets/app.js"), "console.log('v2');");
    const assetUpdatedVersion = extractCacheName(renderServiceWorker(dir, baseHtml));
    expect(assetUpdatedVersion).not.toBe(iconUpdatedVersion);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("service worker navigate fallback uses ignoreVary and returns a network error Response on cache miss", async () => {
  const dir = await mkdtemp(join(tmpdir(), "veylo-pwa-sw-"));
  try {
    await mkdir(join(dir, "assets"), { recursive: true });
    await writeFile(join(dir, "assets/app.js"), "console.log('ok');");
    await writeFile(join(dir, "icon.svg"), "<svg/>");
    await writeFile(join(dir, "manifest.webmanifest"), "{}");

    const swSource = renderServiceWorker(dir, "<!doctype html><html></html>");
    expect(swSource).toContain("match('/', {ignoreVary: true})");
    expectApprovalNavigationNotIntercepted(swSource);
    expect(swSource).toContain("?? Response.error()");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

function expectApprovalNavigationNotIntercepted(source: string) {
  type FetchEvent = {
    request: { url: string; method: string; mode: string };
    respondWith: (response: Promise<Response>) => void;
  };
  const listeners = new Map<string, (event: FetchEvent) => void>();
  const origin = "https://vault.example.org";
  runInNewContext(source, {
    URL,
    self: {
      location: { origin },
      addEventListener: (type: string, listener: (event: FetchEvent) => void) =>
        listeners.set(type, listener),
    },
    fetch: () => Promise.resolve(new Response("network")),
  });
  const handleFetch = requireValue(listeners.get("fetch"));
  for (const path of ["/device-approval", "/device-approval?probe=1"]) {
    let intercepted = false;
    handleFetch({
      request: { url: origin + path, method: "GET", mode: "navigate" },
      respondWith: () => {
        intercepted = true;
      },
    });
    expect(intercepted).toBe(false);
  }
  let intercepted = false;
  handleFetch({
    request: { url: origin + "/", method: "GET", mode: "navigate" },
    respondWith: () => {
      intercepted = true;
    },
  });
  expect(intercepted).toBe(true);
}

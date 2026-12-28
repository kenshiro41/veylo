import verification from "../apps/verification/worker";
import { requireValue } from "../tests/fixtures/required";
import { Buffer } from "node:buffer";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { expect, test } from "bun:test";
import {
  partitionPrecacheAssets,
  posthogConnectOrigin,
  prerenderHeaders,
  renderServiceWorker,
  shellAssetPath,
  stampShellHtml,
  writeShellAsset,
} from "../apps/web/pwa";

test("the verification Worker serves only the dedicated frame and has no vault permissions", async () => {
  const env = { APP_ORIGIN: "https://veylo.ken41.com" };
  const origin = "https://verify-veylo.ken41.com";
  const get = (url: string, method = "GET") => verification.fetch(new Request(url, { method }), env);
  expect(get(env.APP_ORIGIN).status).toBe(404);
  expect(get(origin + "/api/me").status).toBe(404);
  expect(get(origin, "POST").status).toBe(404);
  const frame = get(origin);
  expect(frame.headers.get("Cache-Control")).toBe("no-store");
  const policy = requireValue(frame.headers.get("Content-Security-Policy"));
  expect(policy).toContain("default-src 'none'");
  expect(policy).toContain("frame-ancestors https://veylo.ken41.com;");
  expect(policy).toContain("sandbox allow-scripts allow-same-origin");
  expect(policy).toContain("https://challenges.cloudflare.com/turnstile/v0/api.js;");
  expect(policy).not.toBe(get(origin).headers.get("Content-Security-Policy"));
  const nonce = requireValue(/'nonce-([^']+)'/.exec(policy)?.[1]);
  expect(await frame.text()).toContain(`<script nonce="${nonce}">`);
});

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
  expect(headers).not.toContain("challenges.cloudflare.com");
  expect(headers).toContain("frame-src https://verify-vault.example.org;");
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
    expect(requireValue(baseSw.match(/const ASSETS = \[.*\];/)?.[0])).not.toContain('"/sw.js"');
    expect(requireValue(baseSw.match(/const ASSET_HASHES = \{.*\};/)?.[0])).not.toContain('"/sw.js"');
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
    expect(swSource).toContain('match("/", { ignoreVary: true })');
    expectApprovalNavigationNotIntercepted(swSource);
    expect(swSource).toContain("?? Response.error()");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("stampShellHtml injects idempotent generation meta without changing CSP inline hashes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "veylo-pwa-stamp-"));
  try {
    await mkdir(join(dir, "assets"), { recursive: true });
    await writeFile(join(dir, "assets/app.js"), "console.log('ok');");
    await writeFile(join(dir, "icon.svg"), "<svg/>");
    await writeFile(join(dir, "manifest.webmanifest"), "{}");
    const rawHtml =
      '<!doctype html><html><head><script>window.ok=1;</script><script src="/assets/app.js"></script></head><body></body></html>';
    const first = stampShellHtml(dir, rawHtml);
    expect(first.generation).toMatch(/^[0-9a-f]{16}$/u);
    expect(first.html).toContain(`<meta name="veylo-generation" content="${first.generation}">`);
    const second = stampShellHtml(dir, first.html);
    expect(second).toEqual(first);
    expect(prerenderHeaders(first.html, "https://vault.example.org")).toBe(
      prerenderHeaders(rawHtml, "https://vault.example.org"),
    );
    const sw = renderServiceWorker(dir, first.html);
    expect(sw).toContain(`const GENERATION = '${first.generation}';`);
    expect(sw).toContain(`const EXPECTED_META_GENERATION = "${first.generation}";`);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

interface MockCacheEntry {
  response: Response;
}

class MockCache {
  entries = new Map<string, MockCacheEntry>();

  private keyOf(input: RequestInfo | URL): string {
    if (typeof input === "string") return input;
    return input instanceof URL ? input.pathname : new URL(input.url, "https://vault.example.org").pathname;
  }

  async put(req: RequestInfo | URL, response: Response) {
    this.entries.set(this.keyOf(req), { response: response.clone() });
  }

  async match(req: RequestInfo | URL) {
    return this.entries.get(this.keyOf(req))?.response.clone();
  }

  async keys() {
    return [...this.entries.keys()].map((path) => new Request(`https://vault.example.org${path}`));
  }

  async delete(req: RequestInfo | URL) {
    return this.entries.delete(this.keyOf(req));
  }
}

class MockCacheStorage {
  stores = new Map<string, MockCache>();

  async open(name: string) {
    let cache = this.stores.get(name);
    if (!cache) {
      cache = new MockCache();
      this.stores.set(name, cache);
    }
    return cache;
  }

  async keys() {
    return [...this.stores.keys()];
  }

  async delete(name: string) {
    return this.stores.delete(name);
  }
}

function createSwHarness(
  source: string,
  options: {
    fetchImpl: (input: RequestInfo | URL) => Promise<Response>;
    clients?: { id: string; reply?: unknown }[];
    waiting?: { cacheName: string } | null;
    installing?: boolean;
    navigationPreload?: { disable: () => Promise<void> } | null;
  },
) {
  const caches = new MockCacheStorage();
  const listeners = new Map<string, (event: unknown) => void>();
  let skipWaitingCalled = false;
  let claimed = false;
  const clientMessages: { clientId: string; data: unknown }[] = [];
  const self = {
    location: { origin: "https://vault.example.org" },
    registration: {
      navigationPreload: options.navigationPreload,
      installing: options.installing ? {} : null,
      waiting: options.waiting
        ? {
            postMessage: (data: unknown, ports: MessagePort[]) => {
              if ((data as { type?: string }).type === "VEYLO_SW_GET_INFO") {
                ports[0]?.postMessage({ type: "VEYLO_SW_INFO", cacheName: options.waiting?.cacheName });
              }
            },
          }
        : null,
    },
    clients: {
      claim: async () => {
        claimed = true;
      },
      matchAll: async () =>
        (options.clients ?? []).map((client) => ({
          id: client.id,
          postMessage: (data: unknown, ports?: MessagePort[]) => {
            clientMessages.push({ clientId: client.id, data });
            if (client.reply !== undefined) ports?.[0]?.postMessage(client.reply);
          },
        })),
    },
    skipWaiting: async () => {
      skipWaitingCalled = true;
    },
    addEventListener: (type: string, listener: (event: unknown) => void) => {
      listeners.set(type, listener);
    },
  };
  runInNewContext(source, {
    URL,
    Headers,
    Request,
    Response,
    TextEncoder,
    TextDecoder,
    MessageChannel,
    btoa,
    crypto,
    caches,
    self,
    setTimeout,
    clearTimeout,
    fetch: (input: RequestInfo | URL) => options.fetchImpl(input),
  });
  const dispatch = async (type: string, event: Record<string, unknown>) => {
    const waits: Promise<unknown>[] = [];
    const listener = requireValue(listeners.get(type));
    listener({
      waitUntil: (promise: Promise<unknown>) => waits.push(promise),
      ...event,
    });
    await Promise.all(waits);
  };
  return {
    caches,
    dispatch,
    wasSkipped: () => skipWaitingCalled,
    wasClaimed: () => claimed,
    clientMessages,
  };
}

function makeAssetResponse(
  body: string,
  contentType: string,
  status = 200,
  extraHeaders: Record<string, string> = {},
) {
  return new Response(body, {
    status,
    headers: { "content-type": contentType, ...extraHeaders },
  });
}

test("service worker validates integrity, stages commits, rejects corrupt installs, enforces exclusions, and gates skipWaiting", async () => {
  const dir = await mkdtemp(join(tmpdir(), "veylo-pwa-runtime-"));
  try {
    await mkdir(join(dir, "assets"), { recursive: true });
    const jsBody = "console.log('v1');";
    const cssBody = "body{color:#000}";
    const svgBody = "<svg xmlns='http://www.w3.org/2000/svg'/>";
    const manifestBody = '{"name":"Veylo"}';
    await writeFile(join(dir, "assets/app.js"), jsBody);
    await writeFile(join(dir, "assets/app.css"), cssBody);
    await writeFile(join(dir, "icon.svg"), svgBody);
    await writeFile(join(dir, "manifest.webmanifest"), manifestBody);
    const stamped = stampShellHtml(
      dir,
      '<!doctype html><html><head><link rel="stylesheet" href="/assets/app.css"><script src="/assets/app.js"></script></head><body>ok</body></html>',
    );
    const shellPath = writeShellAsset(dir, stamped.html, stamped.generation);
    const swSource = renderServiceWorker(dir, stamped.html);
    const cacheName = `veylo-shell-${stamped.generation}`;
    const injectedRootHtml = stamped.html.replace(
      "</body>",
      "<script>window.__CF$cv$params={r:'test',t:'123'};</script></body>",
    );
    const validFiles: Record<string, () => Response> = {
      "/": () => makeAssetResponse(injectedRootHtml, "text/html; charset=utf-8"),
      [shellPath]: () =>
        makeAssetResponse(stamped.html, "text/plain; charset=utf-8", 200, {
          "cache-control": "public, max-age=31536000, immutable",
          "content-security-policy": "default-src 'self'",
        }),
      "/assets/app.js": () => makeAssetResponse(jsBody, "application/javascript; charset=utf-8"),
      "/assets/app.css": () => makeAssetResponse(cssBody, "text/css; charset=utf-8"),
      "/icon.svg": () => makeAssetResponse(svgBody, "image/svg+xml"),
      "/manifest.webmanifest": () => makeAssetResponse(manifestBody, "application/manifest+json"),
    };
    const pathOf = (input: RequestInfo | URL) =>
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.pathname
          : new URL(input.url, "https://vault.example.org").pathname;

    // 1. Valid install fetches the non-HTML shell asset (immune to edge HTML injection on '/'),
    // commits atomically without skipWaiting, and restores HTML response headers.
    const okHarness = createSwHarness(swSource, {
      fetchImpl: async (input) => validFiles[pathOf(input)](),
    });
    await okHarness.dispatch("install", {});
    expect(okHarness.wasSkipped()).toBe(false);
    expect(await okHarness.caches.keys()).toEqual([cacheName]);
    const committedRoot = await (await okHarness.caches.open(cacheName)).match("/");
    expect(committedRoot?.headers.get("x-veylo-sw-committed")).toBe("1");
    expect(committedRoot?.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(committedRoot?.headers.get("cache-control")).toBe("no-cache");
    expect(committedRoot?.headers.get("content-security-policy")).toBe("default-src 'self'");
    expect(await committedRoot?.text()).toBe(stamped.html);

    // 2. Reject 404, 200 text/html misdelivery for JS or shell asset, corrupt bytes, and modified shell asset.
    const faults: Record<string, () => Response>[] = [
      { ...validFiles, "/assets/app.js": () => makeAssetResponse("missing", "text/plain", 404) },
      { ...validFiles, "/assets/app.js": () => makeAssetResponse(stamped.html, "text/html") },
      { ...validFiles, "/assets/app.js": () => makeAssetResponse("corrupt!", "application/javascript") },
      { ...validFiles, [shellPath]: () => makeAssetResponse(stamped.html, "text/html") },
      {
        ...validFiles,
        [shellPath]: () =>
          makeAssetResponse(
            stamped.html.replace(stamped.generation, "aaaaaaaaaaaaaaaa"),
            "text/plain; charset=utf-8",
          ),
      },
    ];
    const expectedReasons = [
      "ASSET_VALIDATION_FAILED:/assets/app.js",
      "ASSET_VALIDATION_FAILED:/assets/app.js",
      "ASSET_VALIDATION_FAILED:/assets/app.js",
      "HTML_TYPE_FAILED",
      "HTML_HASH_MISMATCH",
    ];
    for (const [index, faultMap] of faults.entries()) {
      const badHarness = createSwHarness(swSource, {
        clients: [{ id: "tab-1" }],
        fetchImpl: async (input) => faultMap[pathOf(input)](),
      });
      await expect(badHarness.dispatch("install", {})).rejects.toThrow(expectedReasons[index]);
      expect(await badHarness.caches.keys()).toEqual([]);
      expect(badHarness.clientMessages).toContainEqual({
        clientId: "tab-1",
        data: {
          type: "VEYLO_SW_INSTALL_ERROR",
          generation: stamped.generation,
          reason: expectedReasons[index],
        },
      });
    }

    // 3. Activation message requires exact expectedGeneration.
    const replies: unknown[] = [];
    await okHarness.dispatch("message", {
      data: { type: "VEYLO_SW_ACTIVATE", expectedGeneration: "deadbeefdeadbeef" },
      ports: [{ postMessage: (msg: unknown) => replies.push(msg) }],
    });
    expect(okHarness.wasSkipped()).toBe(false);
    expect(replies[0]).toEqual({ ok: false, generation: stamped.generation });
    await okHarness.dispatch("message", {
      data: { type: "VEYLO_SW_ACTIVATE", expectedGeneration: stamped.generation },
      ports: [{ postMessage: (msg: unknown) => replies.push(msg) }],
    });
    expect(okHarness.wasSkipped()).toBe(true);
    expect(replies[1]).toEqual({ ok: true, generation: stamped.generation });

    // 4. Excludes /api, /device-approval, /sw.js, POST, cross-origin.
    for (const [url, method, mode] of [
      ["https://vault.example.org/api/health", "GET", "cors"],
      ["https://vault.example.org/device-approval/extra", "GET", "navigate"],
      ["https://vault.example.org/s/share-id", "GET", "navigate"],
      ["https://vault.example.org/sw.js", "GET", "same-origin"],
      ["https://vault.example.org/assets/app.js", "POST", "cors"],
      ["https://other.example.org/assets/app.js", "GET", "cors"],
    ] as const) {
      let intercepted = false;
      await okHarness.dispatch("fetch", {
        request: { url, method, mode },
        respondWith: () => {
          intercepted = true;
        },
      });
      expect(intercepted).toBe(false);
    }

    // 5. Cache-first navigate returns committed cached HTML even offline; returns error on miss offline.
    let navResponse: Promise<Response> | undefined;
    const offlineHarness = createSwHarness(swSource, {
      fetchImpl: async () => {
        throw new TypeError("offline");
      },
    });
    await offlineHarness.caches.open(cacheName).then(async (cache) => {
      for (const [path, entry] of (await okHarness.caches.open(cacheName)).entries) {
        await cache.put(path, entry.response);
      }
    });
    await offlineHarness.dispatch("fetch", {
      request: { url: "https://vault.example.org/workspace/1", method: "GET", mode: "navigate" },
      respondWith: (res: Promise<Response>) => {
        navResponse = res;
      },
    });
    expect(await (await requireValue(navResponse)).text()).toBe(stamped.html);

    const emptyOffline = createSwHarness(swSource, {
      fetchImpl: async () => {
        throw new TypeError("offline");
      },
    });
    let missResponse: Promise<Response> | undefined;
    await emptyOffline.dispatch("fetch", {
      request: { url: "https://vault.example.org/", method: "GET", mode: "navigate" },
      respondWith: (res: Promise<Response>) => {
        missResponse = res;
      },
    });
    expect((await requireValue(missResponse)).type).toBe("error");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("service worker retains active client, waiting, and bounded unknown caches and prunes obsolete generations", async () => {
  const dir = await mkdtemp(join(tmpdir(), "veylo-pwa-prune-"));
  try {
    await mkdir(join(dir, "assets"), { recursive: true });
    await writeFile(join(dir, "assets/app.js"), "console.log('cur');");
    await writeFile(join(dir, "icon.svg"), "<svg/>");
    await writeFile(join(dir, "manifest.webmanifest"), "{}");
    const stamped = stampShellHtml(dir, "<!doctype html><html><head></head><body>cur</body></html>");
    const swSource = renderServiceWorker(dir, stamped.html);
    const curCache = `veylo-shell-${stamped.generation}`;
    const oldActive = "veylo-shell-1111111111111111";
    const oldUnused = "veylo-shell-2222222222222222";
    const waitingCache = "veylo-shell-3333333333333333";

    const seed = async (caches: MockCacheStorage, name: string, installedAt: number) => {
      const c = await caches.open(name);
      await c.put(
        "/",
        new Response("<!doctype html><html></html>", {
          headers: {
            "content-type": "text/html",
            "x-veylo-sw-committed": "1",
            "x-veylo-sw-installed-at": String(installedAt),
          },
        }),
      );
    };

    const h1 = createSwHarness(swSource, {
      fetchImpl: async () => new Response("nope", { status: 404 }),
      clients: [
        { id: "tab-old", reply: { generation: "1111111111111111" } },
        { id: "tab-cur", reply: { generation: stamped.generation } },
      ],
      waiting: { cacheName: waitingCache },
    });
    await seed(h1.caches, curCache, 500);
    await seed(h1.caches, oldActive, 400);
    await seed(h1.caches, oldUnused, 300);
    await seed(h1.caches, waitingCache, 600);
    await h1.caches.open(`veylo-shell-staging-${stamped.generation}-dead`);
    await h1.dispatch("activate", {});
    expect(h1.wasClaimed()).toBe(true);
    expect((await h1.caches.keys()).sort()).toEqual([oldActive, waitingCache, curCache].sort());

    // Unresponsive unknown client retains up to 3 newest caches (not unbounded).
    const h2 = createSwHarness(swSource, {
      fetchImpl: async () => new Response("nope", { status: 404 }),
      clients: [{ id: "legacy-tab" }],
    });
    await seed(h2.caches, curCache, 500);
    await seed(h2.caches, "veylo-shell-aaaaaaaaaaaaaaaa", 450);
    await seed(h2.caches, "veylo-shell-bbbbbbbbbbbbbbbb", 400);
    await seed(h2.caches, "veylo-shell-cccccccccccccccc", 350);
    await seed(h2.caches, "veylo-shell-dddddddddddddddd", 300);
    await h2.dispatch("activate", {});
    expect((await h2.caches.keys()).sort()).toEqual(
      [
        "veylo-shell-aaaaaaaaaaaaaaaa",
        "veylo-shell-bbbbbbbbbbbbbbbb",
        curCache,
      ].sort(),
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("partitionPrecacheAssets keeps ja/en and shared chunks required while splitting exclusive emoji locales", async () => {
  const dir = await mkdtemp(join(tmpdir(), "veylo-pwa-partition-"));
  try {
    await mkdir(join(dir, "assets"), { recursive: true });
    await writeFile(
      join(dir, "assets/emoji-data-test.js"),
      'var m={ar:()=>e(()=>import(`./ar-aaa.js`),[]),de:()=>e(()=>import(`./de-bbb.js`),[]),en:()=>e(()=>import(`./en-ccc.js`),[]),ja:()=>e(()=>import(`./ja-ddd.js`),[]),"zh-hant":()=>e(()=>import(`./zh-hant-eee.js`),[])};',
    );
    await writeFile(join(dir, "assets/app.js"), 'import "./de-bbb.js";');
    await writeFile(join(dir, "assets/ar-aaa.js"), "export default 1;");
    await writeFile(join(dir, "assets/de-bbb.js"), "export default 2;");
    await writeFile(join(dir, "assets/en-ccc.js"), "export default 3;");
    await writeFile(join(dir, "assets/ja-ddd.js"), "export default 4;");
    await writeFile(join(dir, "assets/zh-hant-eee.js"), "export default 5;");
    const allFiles = [
      "/assets/app.js",
      "/assets/ar-aaa.js",
      "/assets/de-bbb.js",
      "/assets/emoji-data-test.js",
      "/assets/en-ccc.js",
      "/assets/ja-ddd.js",
      "/assets/zh-hant-eee.js",
      "/icon.svg",
      "/manifest.webmanifest",
    ];
    const partitioned = partitionPrecacheAssets(dir, allFiles);
    expect(partitioned.required).toEqual([
      "/assets/app.js",
      "/assets/de-bbb.js",
      "/assets/emoji-data-test.js",
      "/assets/en-ccc.js",
      "/assets/ja-ddd.js",
      "/icon.svg",
      "/manifest.webmanifest",
    ]);
    expect(partitioned.optional).toEqual(["/assets/ar-aaa.js", "/assets/zh-hant-eee.js"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("service worker fetches optional emoji locales on demand with integrity checks and bounded eviction", async () => {
  const dir = await mkdtemp(join(tmpdir(), "veylo-pwa-optional-"));
  try {
    await mkdir(join(dir, "assets"), { recursive: true });
    const emojiCode = [
      "ar",
      "de",
      "es",
      "fa",
      "fr",
      "he",
      "hr",
      "is",
      "it",
      "ja",
    ]
      .map((loc) => `${loc}:()=>e(()=>import(\`./${loc}-1.js\`),[])`)
      .join(",");
    await writeFile(join(dir, "assets/emoji-data-opt.js"), `var m={${emojiCode}};`);
    const bodies: Record<string, string> = {
      "/assets/emoji-data-opt.js": `var m={${emojiCode}};`,
      "/icon.svg": "<svg xmlns='http://www.w3.org/2000/svg'/>",
      "/manifest.webmanifest": '{"name":"Veylo"}',
    };
    await writeFile(join(dir, "icon.svg"), bodies["/icon.svg"]);
    await writeFile(join(dir, "manifest.webmanifest"), bodies["/manifest.webmanifest"]);
    for (const loc of ["ar", "de", "es", "fa", "fr", "he", "hr", "is", "it", "ja"]) {
      const content = `export default "${loc}";`;
      bodies[`/assets/${loc}-1.js`] = content;
      await writeFile(join(dir, `assets/${loc}-1.js`), content);
    }
    const stamped = stampShellHtml(dir, "<!doctype html><html><head></head><body>ok</body></html>");
    bodies["/"] = stamped.html;
    bodies[shellAssetPath(stamped.generation)] = stamped.html;
    const swSource = renderServiceWorker(dir, stamped.html);
    const cacheName = `veylo-shell-${stamped.generation}`;
    const fetchedPaths: string[] = [];
    let corruptAr = false;
    let offline = false;
    const pathOf = (input: RequestInfo | URL) =>
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.pathname
          : new URL(input.url, "https://vault.example.org").pathname;
    const harness = createSwHarness(swSource, {
      fetchImpl: async (input) => {
        if (offline) throw new TypeError("offline");
        const pathname = pathOf(input);
        fetchedPaths.push(pathname);
        if (corruptAr && pathname === "/assets/ar-1.js") {
          return makeAssetResponse("corrupted", "application/javascript");
        }
        const type = pathname === "/" ? "text/html" : pathname.endsWith(".txt") ? "text/plain; charset=utf-8" : pathname.endsWith(".svg") ? "image/svg+xml" : pathname.endsWith(".webmanifest") ? "application/manifest+json" : "application/javascript";
        return makeAssetResponse(bodies[pathname], type);
      },
    });
    await harness.dispatch("install", {});
    expect(fetchedPaths).toContain("/assets/ja-1.js");
    expect(fetchedPaths).not.toContain("/assets/ar-1.js");

    const requestAsset = async (pathname: string) => {
      let pending: Promise<Response> | undefined;
      await harness.dispatch("fetch", {
        request: { url: `https://vault.example.org${pathname}`, method: "GET", mode: "cors" },
        respondWith: (res: Promise<Response>) => {
          pending = res;
        },
      });
      return requireValue(pending);
    };

    corruptAr = true;
    expect((await requestAsset("/assets/ar-1.js")).type).toBe("error");
    corruptAr = false;
    for (const loc of ["ar", "de", "es", "fa", "fr", "he", "hr", "is", "it"]) {
      const res = await requestAsset(`/assets/${loc}-1.js`);
      expect(await res.text()).toBe(bodies[`/assets/${loc}-1.js`]);
    }
    const cache = await harness.caches.open(cacheName);
    const cachedKeys = (await cache.keys()).map((req) => new URL(req.url).pathname);
    expect(cachedKeys).toContain("/assets/ja-1.js");
    expect(cachedKeys).toContain("/");
    expect(cachedKeys.filter((k) => k !== "/assets/ja-1.js" && /^\/assets\/[a-z]{2}-1\.js$/.test(k))).toHaveLength(8);
    expect(cachedKeys).not.toContain("/assets/ar-1.js");
    offline = true;
    expect((await requestAsset("/assets/ar-1.js")).type).toBe("error");
    expect(await (await requestAsset("/assets/it-1.js")).text()).toBe(bodies["/assets/it-1.js"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("service worker disables navigationPreload on activate and reuses preloadResponse safely on cache miss", async () => {
  const dir = await mkdtemp(join(tmpdir(), "veylo-pwa-preload-"));
  try {
    await mkdir(join(dir, "assets"), { recursive: true });
    await writeFile(join(dir, "assets/app.js"), "console.log('p');");
    await writeFile(join(dir, "icon.svg"), "<svg/>");
    await writeFile(join(dir, "manifest.webmanifest"), "{}");
    const stamped = stampShellHtml(dir, "<!doctype html><html><head></head><body>p</body></html>");
    const swSource = renderServiceWorker(dir, stamped.html);
    let disabledCalls = 0;
    let fetchCalls = 0;
    const harness = createSwHarness(swSource, {
      fetchImpl: async () => {
        fetchCalls++;
        return new Response("<!doctype html><html><body>from-fetch</body></html>", {
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      },
      navigationPreload: {
        disable: async () => {
          disabledCalls++;
        },
      },
    });
    await harness.dispatch("activate", {});
    expect(disabledCalls).toBe(1);

    const waitUntilPromises: Promise<unknown>[] = [];
    const requestNav = async (preloadResponse?: Promise<Response>) => {
      let pending: Promise<Response> | undefined;
      await harness.dispatch("fetch", {
        request: { url: "https://vault.example.org/", method: "GET", mode: "navigate" },
        preloadResponse,
        respondWith: (res: Promise<Response>) => {
          pending = res;
        },
        waitUntil: (promise: Promise<unknown>) => {
          waitUntilPromises.push(promise);
        },
      });
      return requireValue(pending);
    };

    // Valid preloadResponse satisfies cache miss without issuing a duplicate fetch.
    const reused = await requestNav(
      Promise.resolve(
        new Response("<!doctype html><html><body>from-preload</body></html>", {
          headers: { "content-type": "text/html; charset=utf-8" },
        }),
      ),
    );
    expect(await reused.text()).toContain("from-preload");
    expect(fetchCalls).toBe(0);

    // Rejected or non-HTML preloadResponse falls back to fetch().
    const afterReject = await requestNav(Promise.reject(new TypeError("preload failed")));
    expect(await afterReject.text()).toContain("from-fetch");
    expect(fetchCalls).toBe(1);

    const afterWrongType = await requestNav(
      Promise.resolve(new Response("nope", { headers: { "content-type": "text/plain" } })),
    );
    expect(await afterWrongType.text()).toContain("from-fetch");
    expect(fetchCalls).toBe(2);

    // Committed cache hit returns immediately while waitUntil drains a pending/rejecting preloadResponse.
    const cache = await harness.caches.open(`veylo-shell-${stamped.generation}`);
    await cache.put(
      "/",
      new Response("<!doctype html><html><body>from-cache</body></html>", {
        headers: {
          "content-type": "text/html; charset=utf-8",
          "x-veylo-sw-committed": "1",
        },
      }),
    );
    const waitUntilBeforeHit = waitUntilPromises.length;
    let rejectPreload!: (reason?: unknown) => void;
    const pendingPreload = new Promise<Response>((_, reject) => {
      rejectPreload = reject;
    });
    const hit = await requestNav(pendingPreload);
    expect(await hit.text()).toContain("from-cache");
    expect(fetchCalls).toBe(2);
    expect(waitUntilPromises).toHaveLength(waitUntilBeforeHit + 1);
    rejectPreload(new TypeError("preload cancelled"));
    await Promise.all(waitUntilPromises);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("service worker falls back to network when Cache Storage open, match, or put fails", async () => {
  const dir = await mkdtemp(join(tmpdir(), "veylo-pwa-cache-fail-"));
  try {
    await mkdir(join(dir, "assets"), { recursive: true });
    const bodies: Record<string, string> = {
      "/assets/app.js": "export const app = 1;",
      "/assets/ar-1.js": 'export default "ar";',
      "/assets/ja-1.js": 'export default "ja";',
      "/assets/other.js": "export const other = 2;",
      "/icon.svg": "<svg/>",
      "/manifest.webmanifest": "{}",
    };
    for (const [path, body] of Object.entries(bodies)) {
      await writeFile(join(dir, path.slice(1)), body);
    }
    const stamped = stampShellHtml(dir, "<!doctype html><html><head></head><body>ok</body></html>");
    bodies["/"] = stamped.html;
    const swSource = renderServiceWorker(dir, stamped.html);
    const cacheName = `veylo-shell-${stamped.generation}`;
    const harness = createSwHarness(swSource, {
      fetchImpl: async (input) => {
        const pathname =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.pathname
              : new URL(input.url, "https://vault.example.org").pathname;
        const type =
          pathname === "/"
            ? "text/html"
            : pathname.endsWith(".svg")
              ? "image/svg+xml"
              : pathname.endsWith(".webmanifest")
                ? "application/manifest+json"
                : "application/javascript";
        return makeAssetResponse(bodies[pathname], type);
      },
    });
    const dispatchFetch = async (pathname: string, mode = "cors") => {
      let pending: Promise<Response> | undefined;
      await harness.dispatch("fetch", {
        request: { url: `https://vault.example.org${pathname}`, method: "GET", mode },
        respondWith: (res: Promise<Response>) => {
          pending = res;
        },
      });
      return requireValue(pending);
    };

    const originalOpen = harness.caches.open.bind(harness.caches);
    const originalKeys = harness.caches.keys.bind(harness.caches);
    let openCalls = 0;
    let failOpen = true;
    harness.caches.open = async (name: string) => {
      openCalls += 1;
      if (failOpen) throw new Error("CacheStorage unavailable");
      return originalOpen(name);
    };
    harness.caches.keys = async () => {
      throw new Error("CacheStorage keys unavailable");
    };

    // 1. Navigate & known asset fall back to network when caches.open fails.
    expect(await (await dispatchFetch("/", "navigate")).text()).toBe(bodies["/"]);
    expect(await (await dispatchFetch("/assets/app.js")).text()).toBe(bodies["/assets/app.js"]);
    // 2. Unknown /assets/* falls back to network when caches.keys fails.
    expect(await (await dispatchFetch("/assets/other.js")).text()).toBe(bodies["/assets/other.js"]);

    // 3. Known & optional assets still return fetched responses when cache.put throws, and resetActiveCache() reopens on next fetch.
    failOpen = false;
    harness.caches.keys = originalKeys;
    const cache = await originalOpen(cacheName);
    const originalPut = cache.put.bind(cache);
    let failPut = true;
    cache.put = async (req, res) => {
      if (failPut) throw new DOMException("Quota exceeded", "QuotaExceededError");
      return originalPut(req, res);
    };

    const openCallsBeforeKnown = openCalls;
    expect(await (await dispatchFetch("/assets/app.js")).text()).toBe(bodies["/assets/app.js"]);
    expect(openCalls).toBe(openCallsBeforeKnown + 1);

    const openCallsBeforeOpt = openCalls;
    expect(await (await dispatchFetch("/assets/ar-1.js")).text()).toBe(bodies["/assets/ar-1.js"]);
    expect(openCalls).toBe(openCallsBeforeOpt + 1);

    // Subsequent fetch reopens active cache (proving resetActiveCache ran) and caches normally once put recovers.
    failPut = false;
    const openCallsBeforeRecover = openCalls;
    expect(await (await dispatchFetch("/assets/app.js")).text()).toBe(bodies["/assets/app.js"]);
    expect(openCalls).toBe(openCallsBeforeRecover + 1);
    expect(await (await cache.match("/assets/app.js"))?.text()).toBe(bodies["/assets/app.js"]);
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
    Response,
    caches: { open: async () => ({ match: async () => undefined }) },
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

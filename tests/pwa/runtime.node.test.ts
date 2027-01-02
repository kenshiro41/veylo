import { createHash } from "node:crypto";
import { createContext, Script } from "node:vm";
import { expect, it, vi, afterEach } from "vite-plus/test";
import { readServiceWorkerParts } from "../../apps/web/pwa-sw";

const scripts = readServiceWorkerParts().map(
  ({ url, source }) => new Script(source, { filename: url.href }),
);
const origin = "https://example.test";
const generation = "abcdef0123456789";
const active = "veylo-shell-" + generation;
const staging = "veylo-staging-";
const known = "/assets/main.js";
const optional = ["/assets/a.js", "/assets/b.js", "/assets/c.js"];
const html = `<!doctype html><html><meta name="veylo-generation" content="${generation}"><script src="${known}"></script></html>`;
const digest = (body: string) => createHash("sha256").update(body).digest("base64");
const js = (body: string) => new Response(body, { headers: { "content-type": "text/javascript" } });
const plain = (body: string) => new Response(body, { headers: { "content-type": "text/plain" } });
const page = (body: string) => new Response(body, { headers: { "content-type": "text/html" } });
const shell = (id: number) => "veylo-shell-" + String(id).padStart(16, "0");

function memoryCache() {
  const entries = new Map<string, Response>();
  return {
    entries,
    keys: async () => Array.from(entries.keys(), (path) => new Request(origin + path)),
    match: async (key: string | Request) =>
      entries.get(typeof key === "string" ? key : new URL(key.url).pathname)?.clone(),
    put: vi.fn(async (path: string, response: Response) => {
      entries.set(path, response);
    }),
    delete: async (request: Request) => entries.delete(new URL(request.url).pathname),
  };
}

type Target = { postMessage: (data: unknown, ports: MessagePort[]) => void };
function runtime({
  waiting,
  installing,
  clients = [],
  channel = MessageChannel,
  document = html,
  assets = [known],
}: {
  waiting?: Target;
  installing?: boolean;
  clients?: (Target & { id: string })[];
  channel?: typeof MessageChannel | null;
  document?: string;
  assets?: string[];
} = {}) {
  const storage = new Map<string, ReturnType<typeof memoryCache>>();
  function cache(name: string) {
    const existing = storage.get(name);
    if (existing) return existing;
    const created = memoryCache();
    storage.set(name, created);
    return created;
  }
  function seed(name: string, at: number, committed = true) {
    cache(name).entries.set(
      "/",
      new Response(name, {
        headers: {
          "x-veylo-sw-installed-at": String(at),
          "x-veylo-sw-committed": committed ? "1" : "0",
        },
      }),
    );
  }
  const open = vi.fn(async (name: string) => cache(name));
  const fetch = vi.fn(async (input: Request) =>
    new URL(input.url).pathname === "/shell.txt" ? plain(document) : js("asset"),
  );
  const showNotification = vi.fn();
  const openWindow = vi.fn();
  const skipWaiting = vi.fn(async () => {});
  const claim = vi.fn(async () => {});
  const disablePreload = vi.fn(async () => {});
  const listeners = new Map<string, (event: object) => void>();
  const context = createContext({
    self: {
      location: { origin },
      skipWaiting,
      registration: {
        waiting,
        installing,
        showNotification,
        navigationPreload: { disable: disablePreload },
      },
      clients: { openWindow, claim, matchAll: async () => clients },
      addEventListener: (name: string, listener: (event: object) => void) =>
        listeners.set(name, listener),
    },
    caches: {
      open,
      keys: async () => [...storage.keys()],
      delete: async (name: string) => storage.delete(name),
    },
    fetch,
    crypto,
    btoa,
    URL,
    Request,
    Response,
    Headers,
    TextEncoder,
    TextDecoder,
    setTimeout,
    clearTimeout,
    MessageChannel: channel ?? undefined,
    CACHE: active,
    CACHE_PREFIX: "veylo-shell-",
    STAGING_PREFIX: staging,
    GENERATION: generation,
    ASSETS: assets,
    ASSET_SET: new Set(assets),
    OPTIONAL_ASSET_SET: new Set(optional),
    ASSET_HASHES: Object.fromEntries(
      [...assets, ...optional].map((path) => [path, digest("asset")]),
    ),
    SHELL_ASSET_PATH: "/shell.txt",
    SHELL_ASSETS: [known],
    HTML_HASH: digest(document),
    EXPECTED_META_GENERATION: generation,
    INLINE_SCRIPT_HASHES: [],
    MAX_OPTIONAL_CACHE_ENTRIES: 2,
    MAX_RETAINED_UNKNOWN_CACHES: 3,
    HARD_MAX_CACHES: 6,
  });
  for (const script of scripts) script.runInContext(context);
  async function dispatch(name: string, event: object) {
    const work: Promise<unknown>[] = [];
    let response: Promise<Response> | undefined;
    const listener = listeners.get(name);
    if (!listener) throw new Error("Missing listener " + name);
    listener({
      ...event,
      waitUntil: (task: Promise<unknown>) => work.push(task),
      respondWith: (task: Promise<Response>) => {
        response = task;
      },
    });
    await Promise.all(work);
    return response;
  }
  function request(path: string, mode = "cors", preloadResponse?: Promise<Response>) {
    return dispatch("fetch", {
      request: { url: origin + path, method: "GET", mode },
      preloadResponse,
    });
  }
  return {
    dispatch,
    showNotification,
    openWindow,
    skipWaiting,
    claim,
    disablePreload,
    cache,
    seed,
    storage,
    fetch,
    open,
    request,
    install: () => dispatch("install", {}),
    prune: () => dispatch("message", { data: { type: "VEYLO_SW_PRUNE" } }),
  };
}

afterEach(() => {
  vi.useRealTimers();
});

it.for(["1", "invalid", "Infinity", "-Infinity"])(
  "evicts the oldest optional entry (timestamp %s) without touching required assets",
  async (at) => {
    const sw = runtime();
    const entries = sw.cache(active).entries;
    entries.set(known, js("main"));
    for (const [path, time] of [
      [optional[0], "2"],
      [optional[1], at],
    ]) {
      entries.set(
        path,
        new Response(path, {
          headers: { "x-veylo-sw-optional": "1", "x-veylo-sw-optional-at": time },
        }),
      );
    }
    await sw.request(optional[2]);
    expect([...entries.keys()]).toStrictEqual([known, optional[0], optional[2]]);
  },
);

it("serves committed HTML before preload and ignores a rejected preload", async () => {
  const sw = runtime();
  sw.seed(active, 1);
  expect(await (await sw.request("/", "navigate", Promise.resolve(page("preload"))))?.text()).toBe(
    active,
  );
  expect(
    await (await sw.request("/", "navigate", Promise.reject(new Error("offline"))))?.text(),
  ).toBe(active);
  expect(sw.fetch).not.toHaveBeenCalled();
});
it("uses preload before network and rejects non-HTML network responses after preload failure", async () => {
  const sw = runtime();
  expect(await (await sw.request("/", "navigate", Promise.resolve(page("preload"))))?.text()).toBe(
    "preload",
  );
  expect(sw.fetch).not.toHaveBeenCalled();
  sw.fetch.mockResolvedValueOnce(page("network"));
  const navigate = () => sw.request("/", "navigate", Promise.reject(new Error("offline")));
  expect(await (await navigate())?.text()).toBe("network");
  expect((await navigate())?.type).toBe("error");
  sw.seed(active, 1, false);
  expect(await (await navigate())?.text()).toBe(active);
});

it.for([known, optional[0]])(
  "reopens the cache after quota failure while still serving %s",
  async (path) => {
    const sw = runtime();
    sw.cache(active).put.mockRejectedValueOnce(new DOMException("full", "QuotaExceededError"));
    expect(await (await sw.request(path))?.text()).toBe("asset");
    sw.storage.delete(active);
    sw.cache(active).entries.set(path, js("replacement"));
    expect(await (await sw.request(path))?.text()).toBe("replacement");
  },
);
it("only reuses other shell caches with a root for old chunks", async () => {
  const sw = runtime();
  const path = "/assets/old.js";
  sw.cache(shell(1)).entries.set(path, js("incomplete"));
  sw.seed(shell(2), 2);
  sw.cache(shell(2)).entries.set(path, js("old"));
  expect(await (await sw.request(path))?.text()).toBe("old");
  expect(sw.fetch).not.toHaveBeenCalled();
});
it.for(["/device-approval", "/device-approval/token", "/api", "/api/pages", "/s/token", "/sw.js"])(
  "bypasses %s",
  async (path) => {
    const sw = runtime();
    sw.seed(active, 1);
    expect(await sw.request(path, "navigate")).toBeUndefined();
    expect(sw.open).not.toHaveBeenCalled();
    expect(sw.fetch).not.toHaveBeenCalled();
  },
);

it("reuses verified chunks from older committed shells without fetching them", async () => {
  const sw = runtime();
  sw.seed(shell(1), 1);
  sw.seed(shell(2), 2);
  sw.cache(shell(1)).entries.set(known, js("asset"));
  sw.cache(shell(2)).entries.set(known, js("stale"));
  await sw.install();
  expect(sw.fetch.mock.calls.map(([request]) => new URL(request.url).pathname)).toStrictEqual([
    "/shell.txt",
  ]);
  expect(await sw.cache(active).entries.get(known)?.text()).toBe("asset");
});

it.for([
  ["wrong hash", true, js("stale")],
  ["wrong MIME", true, page("asset")],
  ["uncommitted shell", false, js("asset")],
] as const)("fetches a replacement for a cached chunk with %s", async ([, committed, response]) => {
  const sw = runtime();
  sw.seed(shell(1), 1, committed);
  sw.cache(shell(1)).entries.set(known, response);
  await sw.install();
  expect(sw.fetch.mock.calls.map(([request]) => new URL(request.url).pathname)).toContain(known);
  expect(await sw.cache(active).entries.get(known)?.text()).toBe("asset");
});

it("limits concurrent copies to six and drains failed copies without committing", async () => {
  const assets = [known, ...Array.from({ length: 6 }, (_, i) => `/assets/chunk-${i}.js`)];
  const sw = runtime({ assets });
  const target = sw.cache(active);
  const gate = Promise.withResolvers<void>();
  const failed = Promise.withResolvers<void>();
  target.put.mockReturnValueOnce(failed.promise).mockReturnValue(gate.promise);
  const install = sw.install();
  await vi.waitFor(() => expect(target.put).toHaveBeenCalledTimes(6));
  failed.reject(new Error("quota"));
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect([...sw.storage.keys()].some((name) => name.startsWith(staging))).toBe(true);
  gate.resolve();
  await expect(install).rejects.toThrow("quota");
  expect(target.put).toHaveBeenCalledTimes(6);
  expect(target.put.mock.calls.map(([path]) => path)).not.toContain("/");
  expect([...sw.storage.keys()]).toStrictEqual([active]);
});

it("commits verified HTML after retrying a stale chunk with reload and clears staging", async () => {
  const sw = runtime();
  sw.fetch.mockResolvedValueOnce(plain(html)).mockResolvedValueOnce(js("stale"));
  await sw.install();
  expect(sw.fetch.mock.calls.map(([request]) => request.cache)).toStrictEqual([
    "reload",
    "default",
    "reload",
  ]);
  expect([...sw.storage.keys()]).toStrictEqual([active]);
  const entries = sw.cache(active).entries;
  expect([...entries.keys()]).toStrictEqual([known, "/"]);
  expect(entries.get("/")?.headers.get("x-veylo-sw-committed")).toBe("1");
  expect(await entries.get(known)?.text()).toBe("asset");
});
it("rejects unexpected inline scripts and cleans staging without committing", async () => {
  const postMessage = vi.fn();
  const sw = runtime({
    document: html.replace("</html>", "<script>extra()</script></html>"),
    clients: [{ id: "a", postMessage }],
  });
  await expect(sw.install()).rejects.toThrow("HTML_INLINE_SCRIPT_COUNT");
  expect(sw.storage.size).toBe(0);
  expect(postMessage).toHaveBeenCalledWith({
    type: "VEYLO_SW_INSTALL_ERROR",
    generation,
    reason: "HTML_INLINE_SCRIPT_COUNT",
  });
});

it.for([
  { failure: "timeout", channel: MessageChannel, send: () => {}, calls: 1 },
  { failure: "missing channel", channel: null, send: () => {}, calls: 0 },
  {
    failure: "detached",
    channel: MessageChannel,
    send: () => {
      throw new Error("detached");
    },
    calls: 1,
  },
])("limits fallback retention for unknown clients ($failure)", async ({ channel, send, calls }) => {
  vi.useFakeTimers();
  const postMessage = vi.fn(send);
  const sw = runtime({ clients: [{ id: "a", postMessage }], channel });
  sw.seed(active, 1);
  for (const id of [2, 5, 4, 3]) sw.seed(shell(id), id);
  const pruning = sw.prune();
  await vi.advanceTimersByTimeAsync(300);
  await pruning;
  expect([...sw.storage.keys()].toSorted()).toStrictEqual([shell(3), shell(4), shell(5), active]);
  expect(postMessage).toHaveBeenCalledTimes(calls);
});
it.for([
  { cacheName: "invalid", protectedNames: [shell(3), shell(4)] },
  { cacheName: shell(1), protectedNames: [shell(1)] },
])(
  "protects the waiting generation or falls back to newer and incomplete shells for $cacheName",
  async ({ cacheName, protectedNames }) => {
    const sw = runtime({
      waiting: { postMessage: (_, ports) => ports[0].postMessage({ cacheName }, []) },
    });
    sw.seed(active, 2);
    sw.seed(shell(1), 1);
    sw.seed(shell(3), 3);
    sw.seed(shell(4), 0, false);
    sw.cache(staging + "old");
    await sw.prune();
    expect([...sw.storage.keys()]).toStrictEqual([active, ...protectedNames]);
  },
);
it("preserves staging during install but caps protected shells at six including the active one", async () => {
  const sw = runtime({ installing: true });
  sw.seed(active, 1);
  sw.cache(staging + "new");
  for (const id of [2, 3, 4, 5, 6, 7, 8]) sw.seed(shell(id), id);
  await sw.prune();
  expect([...sw.storage.keys()]).toStrictEqual([
    active,
    staging + "new",
    shell(4),
    shell(5),
    shell(6),
    shell(7),
    shell(8),
  ]);
});

it("shows only fixed push titles and hands validated links to a focused window or opens one", async () => {
  const client = { id: "tab", url: origin + "/", focus: vi.fn(), postMessage: vi.fn() };
  const activeTab = runtime({ clients: [client] });
  const empty = runtime();
  const close = vi.fn();
  for (const [data, title] of [
    [
      { type: "mention", url: `/${crypto.randomUUID()}/pages/${crypto.randomUUID()}` },
      "ページでメンションされました",
    ],
    [{ type: "device-approval", url: "/?settings=devices" }, "新しい端末の承認待ちがあります"],
  ] as const) {
    await activeTab.dispatch("push", { data: { json: () => data } });
    expect(activeTab.showNotification).toHaveBeenCalledWith(title, { data });
    const notification = { data, close };
    await activeTab.dispatch("notificationclick", { notification });
    expect(client.focus).toHaveBeenCalled();
    expect(client.postMessage).toHaveBeenCalledWith({ type: "veylo-push", url: data.url });
    expect(activeTab.openWindow).not.toHaveBeenCalled();
    await empty.dispatch("notificationclick", { notification });
    expect(empty.openWindow).toHaveBeenCalledWith(data.url);
    expect(close).toHaveBeenCalled();
  }
});

it("rejects malformed pushes and independently rechecks notification click data", async () => {
  const sw = runtime();
  await sw.dispatch("push", {
    data: {
      json: () => {
        throw new SyntaxError();
      },
    },
  });
  for (const data of [
    null,
    { type: "mention", url: "//example.test" },
    { type: "mention", url: "https://example.test/" },
    { type: "mention", url: "/?settings=devices" },
    { type: "device-approval", url: "/?settings=devices#other" },
    { type: "device-approval", url: "/?settings=devices", title: "private" },
    {
      type: "mention",
      url: `/${crypto.randomUUID()}/pages/${crypto.randomUUID()}?redirect=//evil.test`,
    },
  ]) {
    await sw.dispatch("push", { data: { json: () => data } });
    await sw.dispatch("notificationclick", { notification: { data, close: vi.fn() } });
  }
  expect(sw.showNotification).not.toHaveBeenCalled();
  expect(sw.openWindow).not.toHaveBeenCalled();
});

it("handles activate lifecycle, info/activate/client-ready messages, and install error formatting", async () => {
  const sw = runtime();
  sw.seed(active, 2);
  sw.seed(shell(1), 1);

  await sw.dispatch("activate", {});
  expect(sw.disablePreload).toHaveBeenCalledTimes(1);
  expect(sw.claim).toHaveBeenCalledTimes(1);

  // Non-object message is ignored
  await sw.dispatch("message", { data: null });

  // VEYLO_SW_GET_INFO replies on port
  const infoMessages: unknown[] = [];
  await sw.dispatch("message", {
    data: { type: "VEYLO_SW_GET_INFO" },
    ports: [{ postMessage: (msg: unknown) => infoMessages.push(msg) }],
  });
  expect(infoMessages).toMatchObject([{ type: "VEYLO_SW_INFO", generation, cacheName: active }]);

  // VEYLO_SW_ACTIVATE mismatch replies ok: false without skipWaiting
  const activateMessages: unknown[] = [];
  await sw.dispatch("message", {
    data: { type: "VEYLO_SW_ACTIVATE", expectedGeneration: "0000000000000000" },
    ports: [{ postMessage: (msg: unknown) => activateMessages.push(msg) }],
  });
  expect(activateMessages).toMatchObject([{ ok: false, generation }]);
  expect(sw.skipWaiting).not.toHaveBeenCalled();

  // VEYLO_SW_ACTIVATE matching generation calls skipWaiting and replies ok: true
  await sw.dispatch("message", {
    data: { type: "VEYLO_SW_ACTIVATE", expectedGeneration: generation },
    ports: [{ postMessage: (msg: unknown) => activateMessages.push(msg) }],
  });
  expect(activateMessages).toMatchObject([
    { ok: false, generation },
    { ok: true, generation },
  ]);
  expect(sw.skipWaiting).toHaveBeenCalledTimes(1);

  // VEYLO_SW_CLIENT_READY records client generation and prunes
  await sw.dispatch("message", {
    data: { type: "VEYLO_SW_CLIENT_READY", generation: "0000000000000001" },
    source: { id: "client-1" },
  });
  expect(sw.storage.has(active)).toBe(true);

  // Install error with non-standard error name + detached client throwing on postMessage
  const goodClient = { id: "good", postMessage: vi.fn() };
  const detachedClient = {
    id: "bad",
    postMessage: vi.fn(() => {
      throw new Error("detached");
    }),
  };
  const failingSw = runtime({ clients: [detachedClient, goodClient] });
  failingSw.fetch.mockRejectedValueOnce(
    Object.assign(new Error("network down"), { name: "TypeError" }),
  );
  await expect(failingSw.install()).rejects.toThrow("network down");
  expect(goodClient.postMessage).toHaveBeenCalledWith({
    type: "VEYLO_SW_INSTALL_ERROR",
    generation,
    reason: "TypeError",
  });
});

function mockMimeFetch(mimeByPath: Record<string, string>) {
  return async (input: Request) => {
    const pathname = new URL(input.url).pathname;
    if (pathname === "/shell.txt") return plain(html);
    return new Response("asset", {
      headers: { "content-type": mimeByPath[pathname] ?? "application/octet-stream" },
    });
  };
}

it("validates asset MIME types (.css, .woff2, .svg, .webmanifest, .txt, other) and HTML validation failures", async () => {
  const extraAssets = [
    known,
    "/assets/app.css",
    "/assets/font.woff2",
    "/assets/icon.svg",
    "/manifest.webmanifest",
    "/assets/note.txt",
    "/assets/icon.png",
  ];
  const sw = runtime({ assets: extraAssets });
  sw.fetch.mockImplementation(
    mockMimeFetch({
      [known]: "text/javascript",
      "/assets/app.css": "text/css",
      "/assets/font.woff2": "font/woff2",
      "/assets/icon.svg": "image/svg+xml",
      "/manifest.webmanifest": "application/manifest+json",
      "/assets/note.txt": "text/plain",
      "/assets/icon.png": "image/png",
    }),
  );
  await sw.install();
  expect(sw.storage.has(active)).toBe(true);

  // HTML validation errors: invalid document, generation mismatch, missing shell asset, unknown asset ref
  const badDocs: [string, string][] = [
    ["<div>not html</div>", "HTML_INVALID_DOCUMENT"],
    [
      `<!doctype html><html><meta name="veylo-generation" content="0000000000000000"><script src="${known}"></script></html>`,
      "HTML_GENERATION_MISMATCH",
    ],
    [
      `<!doctype html><html><meta name="veylo-generation" content="${generation}"></html>`,
      "HTML_MISSING_SHELL_ASSET",
    ],
    [
      `<!doctype html><html><meta name="veylo-generation" content="${generation}"><script src="${known}"></script><script src="/assets/unknown.js"></script></html>`,
      "HTML_UNKNOWN_ASSET_REF",
    ],
  ];
  for (const [badHtml, expectedReason] of badDocs) {
    const badSw = runtime({ document: badHtml });
    await expect(badSw.install()).rejects.toThrow(expectedReason);
  }
});

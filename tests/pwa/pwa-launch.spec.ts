import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { extname, join, resolve } from "node:path";
import { expect, test } from "@playwright/test";
import * as v from "valibot";
import type * as PqSuite from "../../packages/crypto/src/pq-suite";
import { chooseLocalVault, passkey, unlockPasskey } from "../fixtures/browser/veylo.fixture";

const CONTENT_TYPES: Record<string, string> = {
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".txt": "text/plain; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".woff2": "font/woff2",
};

function clientDir() {
  return resolve(
    process.env.VEYLO_PWA_CLIENT_DIR ?? "apps/web/.cloudflare/output/v1/workers/default/assets",
  );
}

function readPrecachedPqChunk(dir: string) {
  const swSource = readFileSync(join(dir, "sw.js"), "utf8");
  const assetsMatch = swSource.match(/const ASSETS = (\[.*?\]);/u);
  if (!assetsMatch?.[1]) throw new Error("Expected ASSETS array in sw.js");
  const assets = v.parse(v.array(v.string()), JSON.parse(assetsMatch[1]));
  const chunks = assets.filter((path) => /^\/assets\/pq-suite-[A-Za-z0-9_-]+\.js$/u.test(path));
  if (chunks.length !== 1 || !chunks[0]) {
    throw new Error("Expected exactly one precached pq-suite chunk in PQ review build");
  }
  return chunks[0];
}

async function runPqOfflineRoundtrip(path: string) {
  function requirePqSuite(value: unknown): asserts value is typeof PqSuite {
    if (
      typeof value === "object" &&
      value !== null &&
      "createRoot" in value &&
      typeof value.createRoot === "function" &&
      "compositePublicKey" in value &&
      typeof value.compositePublicKey === "function" &&
      "signComposite" in value &&
      typeof value.signComposite === "function" &&
      "verifyComposite" in value &&
      typeof value.verifyComposite === "function" &&
      "kemPublicKey" in value &&
      typeof value.kemPublicKey === "function" &&
      "encapsulate" in value &&
      typeof value.encapsulate === "function" &&
      "decapsulate" in value &&
      typeof value.decapsulate === "function"
    ) {
      return;
    }
    throw new Error(`Expected PQ suite exports from ${path}`);
  }
  const imported: unknown = await import(path);
  requirePqSuite(imported);
  const pq = imported;
  const message = new TextEncoder().encode("offline pq roundtrip");
  const signRoot = await pq.createRoot();
  const publicKey = await pq.compositePublicKey(signRoot);
  const signature = await pq.signComposite(signRoot, message);
  const verified = await pq.verifyComposite(
    Uint8Array.fromBase64(publicKey, { alphabet: "base64url" }),
    Uint8Array.fromBase64(signature, { alphabet: "base64url" }),
    message,
  );
  const tamperedSignature = Uint8Array.fromBase64(signature, { alphabet: "base64url" });
  tamperedSignature[0] ^= 1;
  const tamperedVerified = await pq.verifyComposite(
    Uint8Array.fromBase64(publicKey, { alphabet: "base64url" }),
    tamperedSignature,
    message,
  );
  const kemRoot = await pq.createRoot();
  const recipient = await pq.kemPublicKey(kemRoot);
  const encapsulated = pq.encapsulate(recipient);
  const opened = await pq.decapsulate(kemRoot, encapsulated.publicKey);
  const sameSecret =
    opened.length === encapsulated.sharedSecret.length &&
    opened.every((byte, index) => byte === encapsulated.sharedSecret[index]);
  return {
    verified,
    tamperedVerified,
    sameSecret,
    publicKeyLength: publicKey.length,
    signatureLength: signature.length,
    ciphertextLength: encapsulated.publicKey.length,
  };
}

test("warm SW reload serves shell and core assets from Cache Storage without origin asset fetches", async ({
  browser,
}) => {
  const configuredClientDir = process.env.VEYLO_PWA_CLIENT_DIR;
  const dir = clientDir();
  const pqChunk = configuredClientDir ? readPrecachedPqChunk(dir) : null;
  const requestedPaths: string[] = [];
  const server = createServer((req, res) => {
    const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    requestedPaths.push(pathname);
    const candidate = join(dir, pathname === "/" ? "index.html" : pathname.slice(1));
    const isImmutable = pathname.startsWith("/assets/");
    if (isImmutable && !existsSync(candidate)) {
      res.writeHead(404, { "cache-control": "no-store", "content-type": "text/plain" });
      res.end("Not Found");
      return;
    }
    const filePath = existsSync(candidate) ? candidate : join(dir, "index.html");
    res.writeHead(200, {
      "cache-control": isImmutable ? "public, max-age=31536000, immutable" : "no-cache",
      "content-type": CONTENT_TYPES[extname(filePath)] ?? "application/octet-stream",
    });
    res.end(readFileSync(filePath));
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected TCP address");
  const origin = `http://localhost:${address.port}`;

  const context = await browser.newContext();
  const page = await context.newPage();
  const errors: string[] = [];
  page.on("pageerror", (err) => errors.push(err.message));
  page.on("console", (msg) => {
    if (msg.type() === "error") errors.push(msg.text());
  });
  try {
    await page.goto(origin);
    await passkey(page, true);
    await chooseLocalVault(page);
    await page.getByRole("button", { name: "保管したのでパスキーを設定", exact: true }).click();
    await expect(page.locator(".bn-editor")).toBeVisible();
    await page.getByLabel("ページタイトル").fill("Warm launch note");
    await page.evaluate(async () => {
      await navigator.serviceWorker.ready;
      if (!navigator.serviceWorker.controller) {
        await new Promise<void>((done) =>
          navigator.serviceWorker.addEventListener("controllerchange", () => done(), {
            once: true,
          }),
        );
      }
    });
    if (pqChunk) {
      await expect
        .poll(async () => page.evaluate(async (path) => Boolean(await caches.match(path)), pqChunk))
        .toBe(true);
    }
    await page.getByRole("button", { name: "ロック", exact: true }).click();
    await expect(
      page.getByRole("heading", { name: "保管庫のロックを解除", exact: true }),
    ).toBeVisible();

    requestedPaths.length = 0;
    await context.setOffline(Boolean(pqChunk));
    await page.reload({ waitUntil: "load" });
    await expect(
      page.getByRole("heading", { name: "保管庫のロックを解除", exact: true }),
    ).toBeVisible();
    await unlockPasskey(page);
    await expect(page.getByLabel("ページタイトル")).toHaveValue("Warm launch note");
    await expect(page.locator(".bn-editor")).toBeVisible();
    if (pqChunk) {
      expect(await page.evaluate(runPqOfflineRoundtrip, pqChunk)).toEqual({
        verified: true,
        tamperedVerified: false,
        sameSecret: true,
        publicKeyLength: 2646,
        signatureLength: 4498,
        ciphertextLength: 1451,
      });
    }

    const assetOrShellRequests = requestedPaths.filter((path) => path !== "/sw.js");
    expect(assetOrShellRequests).toEqual([]);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
    await new Promise<void>((done, fail) => server.close((err) => (err ? fail(err) : done())));
  }
});

test("precache budget keeps the approval scanner and optional emoji locales on demand", () => {
  const dir = clientDir();
  const swSource = readFileSync(join(dir, "sw.js"), "utf8");
  const assetsMatch = swSource.match(/const ASSETS = (\[.*?\]);/u);
  const optionalMatch = swSource.match(/const OPTIONAL_ASSETS = (\[.*?\]);/u);
  if (!assetsMatch?.[1] || !optionalMatch?.[1]) {
    throw new Error("Expected ASSETS and OPTIONAL_ASSETS arrays in sw.js");
  }
  const assets = v.parse(v.array(v.string()), JSON.parse(assetsMatch[1]));
  const optional = v.parse(v.array(v.string()), JSON.parse(optionalMatch[1]));
  const totalBytes = assets.reduce(
    (sum, pathname) => sum + readFileSync(join(dir, pathname.slice(1))).byteLength,
    0,
  );
  // Pre-optimization baseline was 65 JS/CSS files + 2 static shell (~5.88 MB raw);
  // required precache includes offline math (temml) and Markdown/Vault import-export while excluding ~2.96 MB of optional emoji locales.
  expect(assets.length).toBeLessThanOrEqual(50);
  expect(totalBytes).toBeLessThan(4_000_000);
  expect(assets.some((p) => /\/assets\/ja-[^/]+\.js$/u.test(p))).toBe(true);
  expect(assets.some((p) => /\/assets\/en-[^/]+\.js$/u.test(p))).toBe(true);
  expect(optional.some((p) => p.startsWith("/assets/device-approval-camera.client-"))).toBe(true);
  expect(assets.some((p) => p.startsWith("/assets/device-approval-payload.client-"))).toBe(true);
  expect(optional.length).toBeGreaterThanOrEqual(20);
  expect(assets.filter((p) => optional.includes(p))).toEqual([]);
});

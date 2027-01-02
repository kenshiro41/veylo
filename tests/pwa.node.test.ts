import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vite-plus/test";
import {
  partitionPrecacheAssets,
  posthogConnectOrigin,
  prerenderHeaders,
  renderServiceWorker,
  shellAssetPath,
  stampShellHtml,
  writeShellAsset,
} from "../apps/web/pwa";

const createdDirs: string[] = [];

function makeClientDir() {
  const dir = mkdtempSync(join(tmpdir(), "veylo-pwa-test-"));
  createdDirs.push(dir);
  mkdirSync(join(dir, "assets"), { recursive: true });
  writeFileSync(join(dir, "icon.svg"), "<svg/>");
  writeFileSync(join(dir, "manifest.webmanifest"), '{"name":"Veylo"}');
  writeFileSync(join(dir, "sw.js"), "// should be excluded from precache");
  writeFileSync(join(dir, "assets/main.js"), 'import "./shared.js"; console.log("ok");');
  writeFileSync(join(dir, "assets/shared.js"), "export const x = 1;");
  writeFileSync(join(dir, "assets/app.css"), "body { margin: 0; }");
  writeFileSync(join(dir, "assets/font.woff2"), Buffer.from([1, 2, 3]));
  writeFileSync(join(dir, "assets/readme.txt"), "ignored extension");
  writeFileSync(
    join(dir, "assets/device-approval-camera.client-abc123.js"),
    "export const cam = true;",
  );
  writeFileSync(
    join(dir, "assets/emoji-data-123.js"),
    `export const locales = {
      ja: () => import("./emoji-ja.js"),
      en: () => import("./emoji-en.js"),
      fr: () => import("./emoji-fr.js"),
      de: () => import("./emoji-de.js"),
    };`,
  );
  writeFileSync(join(dir, "assets/emoji-ja.js"), "export default 'ja';");
  writeFileSync(join(dir, "assets/emoji-en.js"), "export default 'en';");
  writeFileSync(join(dir, "assets/emoji-fr.js"), "export default 'fr';");
  writeFileSync(join(dir, "assets/emoji-de.js"), "export default 'de';");
  // Reference emoji-de from another JS chunk so it stays required
  writeFileSync(join(dir, "assets/extra.js"), 'console.log("emoji-de.js");');
  return dir;
}

afterEach(() => {
  while (createdDirs.length) {
    const dir = createdDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

it("validates PostHog HTTPS origins and rejects missing, non-HTTPS, or invalid URLs", () => {
  expect(posthogConnectOrigin()).toBe("");
  expect(posthogConnectOrigin("http://us.i.posthog.com")).toBe("");
  expect(posthogConnectOrigin("not a url")).toBe("");
  expect(posthogConnectOrigin("https://us.i.posthog.com/path?a=1")).toBe(
    " https://us.i.posthog.com",
  );
});

it("builds CSP prerender headers with inline script SHA-256 hashes and websocket origin", () => {
  const html =
    '<html><head><script>window.__theme="dark";</script><script></script></head><body></body></html>';
  const headers = prerenderHeaders(html, "https://veylo.app/notes", "https://eu.i.posthog.com");
  expect(headers).toContain("Content-Security-Policy:");
  expect(headers).toContain("'sha256-");
  expect(headers).toContain("connect-src 'self' wss://veylo.app https://eu.i.posthog.com");
  expect(headers).toContain("/assets/*");
  expect(headers).toContain("Cache-Control: public, max-age=31536000, immutable");
});

it("partitions precache assets into required and optional (camera + unreferenced non-ja/en emoji locales)", () => {
  const dir = makeClientDir();
  const assetFiles = [
    "/assets/app.css",
    "/assets/device-approval-camera.client-abc123.js",
    "/assets/emoji-data-123.js",
    "/assets/emoji-de.js",
    "/assets/emoji-en.js",
    "/assets/emoji-fr.js",
    "/assets/emoji-ja.js",
    "/assets/extra.js",
    "/assets/font.woff2",
    "/assets/main.js",
    "/assets/shared.js",
    "/icon.svg",
    "/manifest.webmanifest",
  ];
  const { required, optional } = partitionPrecacheAssets(dir, assetFiles);
  expect(optional).toStrictEqual([
    "/assets/device-approval-camera.client-abc123.js",
    "/assets/emoji-fr.js",
  ]);
  expect(required).toContain("/assets/emoji-ja.js");
  expect(required).toContain("/assets/emoji-en.js");
  expect(required).toContain("/assets/emoji-de.js");
  expect(required).not.toContain("/assets/emoji-fr.js");
});

it("stamps generation meta into </head>, <head>, or bare HTML, writes shell asset, and renders service worker", () => {
  const dir = makeClientDir();
  const baseHtml =
    '<!doctype html><html><head><link rel="stylesheet" href="/assets/app.css"><script src="/assets/main.js"></script><script>1+1</script></head><body>ok</body></html>';

  const stamped = stampShellHtml(dir, baseHtml);
  expect(stamped.generation).toMatch(/^[0-9a-f]{16}$/);
  expect(stamped.html).toContain(`<meta name="veylo-generation" content="${stamped.generation}">`);

  // Re-stamping produces the exact same generation (generation meta is stripped before hashing)
  const restamped = stampShellHtml(dir, stamped.html);
  expect(restamped.generation).toBe(stamped.generation);

  // <head> without </head>
  const headOnly = stampShellHtml(dir, "<head><title>x</title>");
  expect(headOnly.html).toContain(
    `<head><meta name="veylo-generation" content="${headOnly.generation}">`,
  );

  // Bare HTML without head tags
  const bare = stampShellHtml(dir, "<div>bare</div>");
  expect(bare.html.startsWith(`<meta name="veylo-generation" content="${bare.generation}">`)).toBe(
    true,
  );

  // writeShellAsset writes stamped HTML to /assets/shell-<gen>.txt
  const assetPath = writeShellAsset(dir, stamped.html, stamped.generation);
  expect(assetPath).toBe(shellAssetPath(stamped.generation));
  expect(readFileSync(join(dir, assetPath.slice(1)), "utf8")).toBe(stamped.html);

  // renderServiceWorker embeds snapshot constants and SW part bodies
  const sw = renderServiceWorker(dir, stamped.html);
  expect(sw).toContain(`const GENERATION = '${stamped.generation}';`);
  expect(sw).toContain(`const EXPECTED_META_GENERATION = ${JSON.stringify(stamped.generation)};`);
  expect(sw).toContain("/assets/app.css");
  expect(sw).toContain("/assets/main.js");
  expect(sw).not.toContain("/assets/readme.txt");
  expect(sw).not.toMatch(/const ASSETS = \[[^\]]*"\/sw\.js"/);
  expect(sw).toContain("ASSET_VALIDATION_FAILED");
});

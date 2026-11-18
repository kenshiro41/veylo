import { requireValue } from "../tests/fixtures/required";
import { Buffer } from "node:buffer";
import { expect, test } from "bun:test";
import { prerenderHeaders } from "../apps/web/pwa";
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
  expect(scriptPolicy).toContain("'wasm-unsafe-eval'");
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
  expect(headers).toContain("/sw.js\n  Cache-Control: no-cache");
});

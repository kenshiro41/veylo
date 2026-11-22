import { requireValue } from "../tests/fixtures/required";
import { Buffer } from "node:buffer";
import { expect, test } from "bun:test";
import { posthogConnectOrigin, prerenderHeaders } from "../apps/web/pwa";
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

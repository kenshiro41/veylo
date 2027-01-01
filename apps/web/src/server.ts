import type { MessageBatch } from "@cloudflare/workers-types";
import handler from "@tanstack/react-start/server-entry";
import { type Env, app as api, scheduled } from "@veylo/api";
import { turnstileOrigin } from "@veylo/shared/turnstile";
export { CryptoRollout, PageRoom } from "@veylo/api";
export default {
  scheduled,
  queue(batch: MessageBatch) {
    if (batch.queue !== "veylo-sync-notifications") throw new Error("UNEXPECTED_QUEUE");
    // Old batches carry only delivery hints. Reconnect and reconciliation recover them from D1.
    batch.ackAll();
  },
  async fetch(request: Request, env: Env, ctx: Parameters<typeof api.fetch>[2]) {
    const path = new URL(request.url).pathname; // Start/Hono use DOM Fetch types; workerd provides the same objects with Worker extensions.
    if (path === "/api" || path.startsWith("/api/")) return api.fetch(request, env, ctx);
    const nonce = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(24))));
    const shared = path.startsWith("/s/");
    const renderRequest =
      shared || path === "/device-approval"
        ? new Request(new URL("/", request.url), request)
        : request;
    const response = await handler.fetch(renderRequest, { context: { nonce } });
    const headers = new Headers(response.headers);
    const development =
      new URL(env.APP_ORIGIN).hostname === "localhost" ||
      new URL(env.APP_ORIGIN).hostname === "127.0.0.1";
    const posthogOrigin =
      env.POSTHOG_HOST && env.POSTHOG_HOST.startsWith("https://")
        ? ` ${new URL(env.POSTHOG_HOST).origin}`
        : "";
    headers.set(
      "Content-Security-Policy",
      `default-src 'self'; script-src 'self' 'nonce-${nonce}'${development ? " 'unsafe-eval' 'unsafe-inline'" : ""}; frame-src ${turnstileOrigin(env.APP_ORIGIN)}; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; media-src 'self' blob:; font-src 'self'; connect-src 'self' ${env.APP_ORIGIN.replace(/^http/, "ws")}${posthogOrigin}; worker-src 'self' blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'`,
    );
    headers.set("X-Content-Type-Options", "nosniff");
    headers.set("Referrer-Policy", "no-referrer");
    if (shared) headers.set("X-Robots-Tag", "noindex, nofollow, noarchive");
    headers.set("X-Frame-Options", "DENY");
    headers.set("Permissions-Policy", "camera=(self), microphone=(), geolocation=()");
    if (!development) {
      headers.set("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
    }
    if (headers.get("Content-Type")?.includes("text/html")) {
      headers.set("Cache-Control", "no-store");
    }
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  },
};

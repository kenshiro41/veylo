import type {
  Request as WorkerRequest,
  Response as WorkerResponse,
  ExecutionContext,
  ExportedHandler,
} from "@cloudflare/workers-types";
import handler from "@tanstack/react-start/server-entry";
import api, { scheduled, type Env } from "@veylo/api";
export { PageRoom } from "@veylo/api";
export default {
  scheduled,
  async fetch(request: Request | WorkerRequest, env: Env, ctx: ExecutionContext) {
    const path = new URL(request.url).pathname;
    // Start/Hono use DOM Fetch types; workerd provides the same objects with Worker extensions.
    if (path === "/api" || path.startsWith("/api/"))
      return api.fetch(request as Request, env, ctx) as unknown as Promise<WorkerResponse>;
    const nonce = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(24))));
    const response = await handler.fetch(request as Request, { context: { nonce } });
    const headers = new Headers(response.headers);
    const development =
      new URL(env.APP_ORIGIN).hostname === "localhost" ||
      new URL(env.APP_ORIGIN).hostname === "127.0.0.1";
    headers.set(
      "Content-Security-Policy",
      `default-src 'self'; script-src 'self' https://challenges.cloudflare.com/turnstile/v0/api.js 'nonce-${nonce}' 'wasm-unsafe-eval'${development ? " 'unsafe-eval' 'unsafe-inline'" : ""}; frame-src https://challenges.cloudflare.com; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; media-src 'self' blob:; font-src 'self'; connect-src 'self' ${env.APP_ORIGIN.replace(/^http/, "ws")}; worker-src 'self' blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'`,
    );
    headers.set("X-Content-Type-Options", "nosniff");
    headers.set("Referrer-Policy", "no-referrer");
    headers.set("X-Frame-Options", "DENY");
    headers.set("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
    if (!development)
      headers.set("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
    if (headers.get("Content-Type")?.includes("text/html"))
      headers.set("Cache-Control", "no-store");
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    }) as unknown as WorkerResponse;
  },
} satisfies ExportedHandler<Env>;

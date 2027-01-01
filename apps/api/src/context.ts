import {
  type Request as WorkerRequest,
  type D1Database,
  type WebSocket as WorkerWebSocket,
} from "@cloudflare/workers-types";
import { type Context } from "hono";
import { setCookie } from "hono/cookie";
import { HTTPException } from "hono/http-exception";
import { REAUTH_LIFETIME } from "@veylo/auth";
import { D1AccountRepository } from "@veylo/db";
import { requireValue } from "@veylo/shared";
export interface Env {
  DB: D1Database;
  ERASURE_LEDGER?: Env["FILES"];
  FILES: {
    list?(options: { prefix: string; limit: number }): Promise<{ objects: unknown[] }>;
    get(key: string): Promise<{
      body: ReadableStream<Uint8Array>;
      httpEtag: string;
      text(): Promise<string>;
    } | null>;
    put(
      key: string,
      value: string | Uint8Array,
      options: { httpMetadata: { contentType: string }; onlyIf: { etagDoesNotMatch: string } },
    ): Promise<unknown>;
    delete(key: string): Promise<void>;
  };
  CRYPTO_ROLLOUT?: {
    idFromName(name: string): unknown;
    get(id: unknown): { fetch(url: string): Promise<{ status: number }> };
  };
  PAGES: {
    idFromName(name: string): unknown;
    get(id: unknown): {
      fetch(request: WorkerRequest): Promise<
        Pick<Response, "ok" | "status" | "headers" | "body"> & {
          webSocket?: WorkerWebSocket | null;
        }
      >;
    };
  };
  APP_ORIGIN: string;
  VAPID_PUBLIC_KEY?: string;
  VAPID_PRIVATE_KEY?: string;
  VAPID_SUBJECT?: string;
  WORKSPACE_DEPARTURE_REVIEW?: "1";
  WORKSPACE_KEY_DISTRIBUTION?: "review";
  RECOVERY_MANAGEMENT?: "review";
  ACCOUNT_ERASURE?: "review";
  RP_ID: string;
  TURNSTILE_SITE_KEY: string;
  TURNSTILE_SECRET_KEY: string;
  POSTHOG_HOST?: string;
  RATE_LIMITER?: { limit(options: { key: string }): Promise<{ success: boolean }> };
  AUTH_LIMITER?: { limit(options: { key: string }): Promise<{ success: boolean }> };
}
export type Session = NonNullable<Awaited<ReturnType<D1AccountRepository["session"]>>>["session"];
type SessionDevice = NonNullable<Awaited<ReturnType<D1AccountRepository["session"]>>>["device"];
export type AppEnv = {
  Bindings: Env;
  Variables: {
    session: Session | undefined;
    device: SessionDevice | undefined;
    approved: boolean;
    correlationId: string;
    startedAt: number;
  };
};
export type Ctx = Context<AppEnv>;
export const accounts = (c: Ctx, requireRecent = false) =>
  new D1AccountRepository(
    c.env.DB,
    c.get("session")?.id,
    requireRecent ? REAUTH_LIFETIME : undefined,
  );
export const bytes = (s: string) =>
  Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
export const base64 = (b: Uint8Array) =>
  btoa(Array.from(b, (c) => String.fromCharCode(c)).join(""))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
export const secure = (c: Ctx) => new URL(c.env.APP_ORIGIN).protocol === "https:";
export const cookieName = (c: Ctx, name: string) => `${secure(c) ? "__Host-" : ""}veylo_${name}`;
export function turnstileConfigured(c: Ctx) {
  const origin = new URL(c.env.APP_ORIGIN);
  const local =
    origin.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(origin.hostname);
  const keys = [c.env.TURNSTILE_SITE_KEY, c.env.TURNSTILE_SECRET_KEY];
  return keys.every(Boolean) && (local || !keys.some((key) => /^[123]x000000/.test(key)));
}
export function cookie(c: Ctx, name: string, value: string, maxAge: number) {
  setCookie(c, cookieName(c, name), value, {
    httpOnly: true,
    secure: secure(c),
    sameSite: "Strict",
    path: "/",
    maxAge,
  });
}
export function recent(c: Ctx) {
  if (Date.now() - currentSession(c).reauthAt >= REAUTH_LIFETIME) {
    throw new HTTPException(403, { message: "REAUTH_REQUIRED" });
  }
}
export function assertRequestOrigin(c: Ctx) {
  if (
    !["GET", "HEAD", "OPTIONS"].includes(c.req.method) &&
    (c.req.header("Origin") !== c.env.APP_ORIGIN ||
      c.req.header("X-Veylo-Request") !== "1" ||
      c.req.header("Content-Type")?.split(";")[0] !== "application/json")
  ) {
    throw new HTTPException(403, { message: "ORIGIN_REJECTED" });
  }
}
export const currentSession = (c: Ctx): Session => requireValue(c.get("session"));

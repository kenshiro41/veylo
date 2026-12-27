import * as v from "valibot";
import { vi } from "vite-plus/test";
import { recordSchema } from "../../packages/shared/src/index";
export function requestPath(input: string | URL | Request) {
  return input instanceof Request ? input.url : input.toString();
}
export function jsonBody(init?: RequestInit): Record<string, unknown> {
  if (typeof init?.body !== "string") throw new Error("Expected a JSON request body");
  const value: unknown = JSON.parse(init.body);
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Expected a JSON object");
  }
  return v.parse(recordSchema, value);
}

export type FetchRouteHandler = (path: string, init?: RequestInit) => Response | Promise<Response>;

export function routeFetch(
  routes: Partial<Record<string, FetchRouteHandler>>,
  fallback: FetchRouteHandler = () => Response.json({ events: [], cursor: 0, more: false }),
) {
  return vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const path = requestPath(input);
    const pathname = path.split("?")[0];
    const method = (init?.method ?? "GET").toUpperCase();
    const handler =
      routes[`${method} ${path}`] ??
      routes[path] ??
      routes[`${method} ${pathname}`] ??
      routes[pathname] ??
      fallback;
    return handler(path, init);
  });
}

export type ApiRouteHandler = (path: string, body?: Record<string, unknown>) => unknown;

export function routeApi(
  routes: Partial<Record<string, ApiRouteHandler>>,
  fallback: ApiRouteHandler = () => ({ events: [], cursor: 0, more: false }),
): ApiRouteHandler {
  return (path, body) => {
    const pathname = path.split("?")[0];
    const method = body ? "POST" : "GET";
    const handler =
      routes[`${method} ${path}`] ??
      routes[path] ??
      routes[`${method} ${pathname}`] ??
      routes[pathname] ??
      fallback;
    return handler(path, body);
  };
}

import * as v from "valibot";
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

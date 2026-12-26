import { HTTPException } from "hono/http-exception";
import * as v from "valibot";
import { type Ctx } from "../context";
import { logFailure, logOperation, operationForPath } from "../observability/log-failure";

const DEFAULT_HTTP_ERROR: Partial<Record<number, string>> = {
  400: "INVALID_REQUEST",
  401: "AUTH_REQUIRED",
  403: "FORBIDDEN",
  404: "NOT_FOUND",
  409: "CONFLICT",
  429: "RATE_LIMITED",
};

const ERROR_STATUS: Partial<Record<string, 400 | 401 | 403 | 404 | 409 | 422 | 429>> = {
  WRITE_BUDGET_EXCEEDED: 429,
  SESSION_EXPIRED: 401,
  DEVICE_REVOKED: 401,
  REAUTH_REQUIRED: 403,
  DEVICE_KEY_MISMATCH: 403,
  WORKSPACE_READ_ONLY: 403,
  ITEM_NOT_FOUND: 404,
  RECOVERY_KEY_INVALID: 400,
  KEY_REFRESH_REQUIRED: 422,
  SYNC_ROLLBACK: 409,
  MUTATION_REUSE: 409,
  LAST_APPROVED_DEVICE: 409,
  DEVICE_APPROVAL_CONFLICT: 409,
  RECOVERY_NOT_CONFIGURED: 409,
};

export function handleError(error: Error, c: Ctx) {
  const context = {
    operation: operationForPath(c.req.path, c.req.method),
    appOrigin: c.env.APP_ORIGIN,
    correlationId: c.get("correlationId"),
    durationMs: Date.now() - c.get("startedAt"),
  };
  if (error instanceof HTTPException) {
    const code = error.message || DEFAULT_HTTP_ERROR[error.status] || "REQUEST_FAILED";
    logOperation(context.operation, code, { ...context, status: error.status });
    return c.json({ error: code }, error.status);
  }
  const status = ERROR_STATUS[error.message];
  if (status) {
    const code = error.message === "ITEM_NOT_FOUND" ? "NOT_FOUND" : error.message;
    logOperation(context.operation, code, { ...context, status });
    return c.json({ error: code }, status);
  }
  if (error instanceof v.ValiError || error instanceof SyntaxError) {
    logOperation(context.operation, "INVALID_REQUEST", { ...context, status: 400 });
    return c.json({ error: "INVALID_REQUEST" }, 400);
  }
  logFailure("API_REQUEST_FAILED", { ...context, status: 500 });
  return c.json({ error: "REQUEST_FAILED" }, 500);
}

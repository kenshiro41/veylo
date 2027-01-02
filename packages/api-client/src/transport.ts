import { PQ_REVIEW, PQ_SUITE, isRecord } from "@veylo/shared";

export class TurnstileWaitError extends Error {}

export type TurnstileWait =
  | { kind: "challenge"; signal?: AbortSignal }
  | {
      kind: "bounded";
      signal?: AbortSignal;
      /** Deadline in the current realm's monotonic performance.now() time base. */
      deadline: number;
      /** Wait for explicit user confirmation before starting a new challenge. */
      manualRetry: boolean;
    };

export type RequestOptions = AbortSignal | { signal?: AbortSignal; retryDeadline?: number };
type TurnstileHandler = (sitekey: string, wait: TurnstileWait) => Promise<void>;

let turnstileHandler: TurnstileHandler | undefined;
export function setTurnstileHandler(handler: TurnstileHandler) {
  turnstileHandler = handler;
  return () => {
    if (turnstileHandler === handler) turnstileHandler = undefined;
  };
}

function extractApiErrorCode(data: unknown): string | undefined {
  if (!isRecord(data) || typeof data.error !== "string" || data.error.length === 0) {
    return undefined;
  }
  return data.error;
}

export class ApiError extends Error {
  readonly code: string | undefined;
  constructor(
    public status: number,
    public data: unknown,
  ) {
    super(`API: ${status}`);
    this.code = extractApiErrorCode(data);
  }
}

export function isApiErrorCode(
  error: unknown,
  code: string | readonly string[],
  status?: number,
): boolean {
  if (!(error instanceof ApiError) || error.code === undefined) return false;
  if (status !== undefined && error.status !== status) return false;
  return typeof code === "string" ? error.code === code : code.includes(error.code);
}

function turnstileChallenge(
  data: unknown,
): data is { error: "TURNSTILE_REQUIRED"; sitekey: string } {
  return (
    extractApiErrorCode(data) === "TURNSTILE_REQUIRED" &&
    isRecord(data) &&
    typeof data.sitekey === "string"
  );
}
export function isTurnstileFailure(error: unknown) {
  return (
    error instanceof TurnstileWaitError ||
    (error instanceof ApiError && error.status === 403 && turnstileChallenge(error.data))
  );
}

async function parseResponseBody(response: Response): Promise<unknown> {
  const text = await response.text();
  try {
    return JSON.parse(text);
  } catch (error) {
    if (response.ok) throw error;
    return null;
  }
}
function requestInit(body: unknown, method: string): RequestInit {
  return {
    method,
    credentials: "same-origin",
    headers:
      body === undefined
        ? {}
        : {
            "Content-Type": "application/json",
            "X-Veylo-Request": "1",
            ...(PQ_REVIEW && { "X-Veylo-Suite": PQ_SUITE }),
          },
    body: body === undefined ? undefined : JSON.stringify(body),
    cache: "no-store",
  };
}

async function send(path: string, init: RequestInit, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const timeout = AbortSignal.timeout(30_000);
  const response = await fetch(`/api${path}`, {
    ...init,
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  const data = await parseResponseBody(response);
  return { response, data };
}

function requiredSitekey(path: string, { response, data }: Awaited<ReturnType<typeof send>>) {
  if (path !== "/turnstile/verify" && response.status === 403 && turnstileChallenge(data)) {
    return data.sitekey;
  }
}

function assertWaitDeadline(wait: TurnstileWait) {
  if (wait.kind === "bounded" && wait.deadline <= performance.now()) {
    throw new TurnstileWaitError("安全確認の有効期限が切れました");
  }
}

function turnstileWait(
  signal: AbortSignal | undefined,
  retryDeadline: number | undefined,
  replayed: boolean,
): TurnstileWait {
  if (retryDeadline === undefined) return { kind: "challenge", signal };
  return { kind: "bounded", signal, deadline: retryDeadline, manualRetry: replayed };
}

function normalizeOptions(options?: RequestOptions) {
  return options instanceof AbortSignal ? { signal: options, retryDeadline: undefined } : options;
}

// Share immutable ciphertext only. Session, authorization and sync reads need fresh responses.
const fileReads = new Map<string, Promise<unknown>>();
let writes = 0;

export async function request(
  path: string,
  body?: unknown,
  method = body === undefined ? "GET" : "POST",
  options?: RequestOptions,
): Promise<unknown> {
  if (method === "GET") return performRequest(path, body, method, options);
  // A write can change the session (including logout) or remove a file.
  fileReads.clear();
  writes++;
  try {
    return await performRequest(path, body, method, options);
  } finally {
    writes--;
  }
}

async function performRequest(
  path: string,
  body: unknown,
  method: string,
  options?: RequestOptions,
) {
  const { signal, retryDeadline } = normalizeOptions(options) ?? {};
  const init = requestInit(body, method);
  if (
    method === "GET" &&
    (path.startsWith("/files/") ||
      path.startsWith("/account/avatar/") ||
      /^\/workspaces\/[^/]+\/members\/[^/]+\/avatar\//.test(path))
  ) {
    init.cache = "no-cache";
  }
  let result = await send(path, init, signal);
  let sitekey = requiredSitekey(path, result);
  let replayed = false;
  while (sitekey !== undefined) {
    const handler = turnstileHandler;
    if (!handler) break;
    const wait = turnstileWait(signal, retryDeadline, replayed);
    signal?.throwIfAborted();
    assertWaitDeadline(wait);
    await handler(sitekey, wait);
    assertWaitDeadline(wait);
    result = await send(path, init, signal);
    if (retryDeadline === undefined) break;
    replayed = true;
    sitekey = requiredSitekey(path, result);
  }
  if (!result.response.ok) throw new ApiError(result.response.status, result.data);
  return result.data;
}
export function get(path: string, signal?: AbortSignal): Promise<unknown> {
  if (signal || writes || !path.startsWith("/files/")) {
    return request(path, undefined, "GET", signal);
  }
  const pending = fileReads.get(path);
  if (pending) return pending;
  const read = request(path).finally(() => {
    if (fileReads.get(path) === read) fileReads.delete(path);
  });
  fileReads.set(path, read);
  return read;
}

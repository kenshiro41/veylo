export class TurnstileWaitError extends Error {}

export type TurnstileWait = {
  signal?: AbortSignal;
  /** Deadline in the current realm's monotonic performance.now() time base. */
  retryDeadline?: number;
  /** Wait for explicit user confirmation instead of starting a widget automatically. */
  retryMessage?: string;
  /** Skip automatic challenge and replay when 403 TURNSTILE_REQUIRED is returned. */
  skipChallenge?: boolean;
};
type TurnstileHandler = (sitekey: string, wait: TurnstileWait) => Promise<void>;

let turnstileHandler: TurnstileHandler | undefined;
let turnstileManualRetry = false;
export function setTurnstileHandler(
  handler: TurnstileHandler,
  options?: { manualRetry?: boolean },
) {
  turnstileHandler = handler;
  turnstileManualRetry = options?.manualRetry ?? false;
  return () => {
    if (turnstileHandler === handler) {
      turnstileHandler = undefined;
      turnstileManualRetry = false;
    }
  };
}
export class ApiError extends Error {
  constructor(
    public status: number,
    public data: unknown,
  ) {
    super(`API: ${status}`);
  }
}
function turnstileChallenge(
  data: unknown,
): data is { error: "TURNSTILE_REQUIRED"; sitekey: string } {
  return (
    !!data &&
    typeof data === "object" &&
    "error" in data &&
    data.error === "TURNSTILE_REQUIRED" &&
    "sitekey" in data &&
    typeof data.sitekey === "string"
  );
}
export function turnstileChallengeSitekey(error: unknown) {
  if (error instanceof ApiError && error.status === 403 && turnstileChallenge(error.data))
    return error.data.sitekey;
}
export function isTurnstileFailure(error: unknown) {
  return error instanceof TurnstileWaitError || turnstileChallengeSitekey(error) !== undefined;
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
      body === undefined ? {} : { "Content-Type": "application/json", "X-Veylo-Request": "1" },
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
  if (path !== "/turnstile/verify" && response.status === 403 && turnstileChallenge(data))
    return data.sitekey;
}

function assertWaitDeadline({ retryDeadline }: TurnstileWait) {
  if (retryDeadline !== undefined && retryDeadline <= performance.now())
    throw new TurnstileWaitError("登録の安全確認期限が切れました");
}

export async function waitForTurnstileRetry(
  sitekey: string,
  wait: TurnstileWait & { retryMessage: string },
) {
  const handler = turnstileHandler;
  if (!handler || !turnstileManualRetry) return false;
  wait.signal?.throwIfAborted();
  assertWaitDeadline(wait);
  await handler(sitekey, wait);
  assertWaitDeadline(wait);
  return true;
}

export async function request(
  path: string,
  body?: unknown,
  method = body === undefined ? "GET" : "POST",
  options?: AbortSignal | TurnstileWait,
): Promise<unknown> {
  const wait: TurnstileWait =
    options instanceof AbortSignal ? { signal: options } : (options ?? {});
  const { signal } = wait;
  const init = requestInit(body, method);
  let result = await send(path, init, signal);
  const sitekey = wait.skipChallenge ? undefined : requiredSitekey(path, result);
  if (sitekey !== undefined && turnstileHandler) {
    signal?.throwIfAborted();
    assertWaitDeadline(wait);
    await turnstileHandler(sitekey, wait);
    assertWaitDeadline(wait);
    result = await send(path, init, signal);
  }
  if (!result.response.ok) throw new ApiError(result.response.status, result.data);
  return result.data;
}
export function get(path: string, signal?: AbortSignal): Promise<unknown> {
  return request(path, undefined, "GET", signal);
}

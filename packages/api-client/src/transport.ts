let turnstileHandler: ((sitekey: string) => Promise<void>) | undefined;
export function setTurnstileHandler(handler: (sitekey: string) => Promise<void>) {
  turnstileHandler = handler;
  return () => {
    if (turnstileHandler === handler) turnstileHandler = undefined;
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
async function parseResponseBody(response: Response): Promise<unknown> {
  const text = await response.text();
  try {
    return JSON.parse(text);
  } catch (error) {
    if (response.ok) throw error;
    return null;
  }
}
export async function request(
  path: string,
  body?: unknown,
  method = body === undefined ? "GET" : "POST",
  signal?: AbortSignal,
): Promise<unknown> {
  const init: RequestInit = {
    method,
    credentials: "same-origin",
    headers:
      body === undefined ? {} : { "Content-Type": "application/json", "X-Veylo-Request": "1" },
    body: body === undefined ? undefined : JSON.stringify(body),
    cache: "no-store",
  };
  const send = async () => {
    const timeout = AbortSignal.timeout(30_000);
    const response = await fetch(`/api${path}`, {
      ...init,
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    const data = await parseResponseBody(response);
    return { response, data };
  };
  let { response, data } = await send();
  if (
    path !== "/turnstile/verify" &&
    response.status === 403 &&
    turnstileChallenge(data) &&
    turnstileHandler
  ) {
    signal?.throwIfAborted();
    await turnstileHandler(data.sitekey);
    signal?.throwIfAborted();
    ({ response, data } = await send());
  }
  if (!response.ok) throw new ApiError(response.status, data);
  return data;
}
export function get(path: string, signal?: AbortSignal): Promise<unknown> {
  return request(path, undefined, "GET", signal);
}

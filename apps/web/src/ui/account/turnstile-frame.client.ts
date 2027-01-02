import { turnstileOrigin } from "@veylo/shared/turnstile";
import { type Challenge, failed } from "./turnstile-coordinator.client";

export function mountChallenge(container: HTMLElement, challenge: Challenge, compact: boolean) {
  const origin = turnstileOrigin(location.origin);
  const id = crypto.randomUUID();
  const frame = document.createElement("iframe");
  frame.title = "安全確認（Cloudflare Turnstile）";
  frame.sandbox.add("allow-scripts", "allow-same-origin");
  frame.referrerPolicy = "no-referrer";
  frame.width = compact ? "150" : "300";
  frame.height = compact ? "140" : "65";
  frame.style.border = "0";
  frame.src = `${origin}/#${new URLSearchParams({ id, sitekey: challenge.sitekey, size: compact ? "compact" : "normal" })}`;

  function receive(event: MessageEvent<unknown>) {
    if (event.origin !== origin || !event.source || event.source !== frame.contentWindow) return;
    const data = event.data;
    if (
      !data ||
      typeof data !== "object" ||
      !("id" in data) ||
      data.id !== id ||
      !("token" in data) ||
      Object.keys(data).length !== 2
    ) {
      return;
    }
    if (data.token === null) {
      fail();
    } else if (
      typeof data.token === "string" &&
      data.token.length > 0 &&
      data.token.length <= 2048
    ) {
      dispose();
      challenge.submit(data.token);
    }
  }
  function fail() {
    dispose();
    challenge.reject(failed());
  }
  function dispose() {
    clearTimeout(timeout);
    window.removeEventListener("message", receive);
    challenge.signal.removeEventListener("abort", dispose);
    frame.remove();
  }
  const timeout = setTimeout(fail, 120000);
  challenge.signal.addEventListener("abort", dispose, { once: true });
  window.addEventListener("message", receive);
  container.append(frame);
  return dispose;
}

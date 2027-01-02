import { turnstileOrigin } from "../../packages/shared/src/turnstile";

export default {
  fetch(request: Request, env: { APP_ORIGIN: string }): Response {
    const url = new URL(request.url);
    const parent = new URL(env.APP_ORIGIN).origin;
    if (
      request.method !== "GET" ||
      url.pathname !== "/" ||
      url.origin !== turnstileOrigin(parent)
    ) {
      return new Response(null, { status: 404 });
    }
    const nonce = crypto.randomUUID();
    const loader = "https://challenges.cloudflare.com/turnstile/v0/api.js";
    return new Response(
      `<!doctype html><html lang="ja"><meta charset="utf-8">
<title>安全確認</title><body style="margin:0"><div id="widget"></div><noscript>安全確認を表示するにはJavaScriptを有効にしてください。</noscript>
<script nonce="${nonce}">
const params = new URLSearchParams(location.hash.slice(1));
const id = params.get("id");
const sitekey = params.get("sitekey");
const send = token => parent.postMessage({ id, token }, ${JSON.stringify(parent)});
const fail = () => send(null);
if (parent !== window && id && sitekey) {
  const script = document.createElement("script");
  script.src = "${loader}?render=explicit";
  script.onerror = fail;
  script.onload = () => {
    try {
      window.turnstile.render(document.getElementById("widget"), {
        sitekey, action: "api", language: "ja",
        size: params.get("size") === "compact" ? "compact" : "normal",
        callback: send, "error-callback": fail, "expired-callback": fail, "timeout-callback": fail
      });
    } catch { fail(); }
  };
  document.head.append(script);
}
</script></body></html>`,
      {
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
          "Referrer-Policy": "no-referrer",
          "X-Content-Type-Options": "nosniff",
          "Permissions-Policy":
            "camera=(), microphone=(), geolocation=(), publickey-credentials-get=(), publickey-credentials-create=()",
          "Content-Security-Policy": `default-src 'none'; script-src 'nonce-${nonce}' ${loader}; style-src 'unsafe-inline'; frame-src https://challenges.cloudflare.com; frame-ancestors ${parent}; base-uri 'none'; form-action 'none'; sandbox allow-scripts allow-same-origin`,
        },
      },
    );
  },
};

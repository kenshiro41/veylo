export async function humanCookie(secret: string, secure = true, expiresAt = Date.now() + 3600000) {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign("HMAC", key, encoder.encode(String(expiresAt)));
  const encoded = btoa(String.fromCharCode(...new Uint8Array(signature)));
  return `${secure ? "__Host-" : ""}veylo_human=${encodeURIComponent(`${expiresAt}.${encoded}`)}`;
}

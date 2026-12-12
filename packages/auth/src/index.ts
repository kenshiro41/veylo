export function randomToken() {
  return btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}
export async function tokenHash(value: string) {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(hash), (n) => n.toString(16).padStart(2, "0")).join("");
}
export const SESSION_LIFETIME = 24 * 60 * 60 * 1000;
export const SESSION_IDLE = 60 * 60 * 1000;
export const REAUTH_LIFETIME = 5 * 60 * 1000;

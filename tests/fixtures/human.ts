import { generateSignedCookie } from "hono/cookie";

export async function humanCookie(secret: string, secure = true, expiresAt = Date.now() + 3600000) {
  const name = `${secure ? "__Host-" : ""}veylo_human`;
  const header = await generateSignedCookie(name, String(expiresAt), secret, {
    secure,
    path: "/",
  });
  return header.split(";")[0];
}

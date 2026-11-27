import { getCookie } from "hono/cookie";
import { tokenHash } from "@veylo/auth";
import { type Ctx, accounts, cookie, cookieName } from "../context";

const MAX_DEVICE_TOKENS = 16;
const DEVICE_TOKEN_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

export type CookieDevice = NonNullable<
  Awaited<ReturnType<ReturnType<typeof accounts>["deviceByTokenHash"]>>
>;

export type CookieDeviceEntry = {
  token: string;
  device: CookieDevice | undefined;
};

export function readDeviceTokens(c: Ctx): string[] {
  const raw = getCookie(c, cookieName(c, "device"));
  if (!raw) return [];
  const tokens: string[] = [];
  const seen = new Set<string>();
  for (const part of raw.split(".")) {
    if (!DEVICE_TOKEN_PATTERN.test(part) || seen.has(part)) continue;
    seen.add(part);
    tokens.push(part);
    if (tokens.length >= MAX_DEVICE_TOKENS) break;
  }
  return tokens;
}

export async function lookupCookieDevices(c: Ctx): Promise<CookieDeviceEntry[]> {
  const tokens = readDeviceTokens(c);
  if (!tokens.length) return [];
  if (tokens.length === 1) {
    const device = await accounts(c).deviceByTokenHash(await tokenHash(tokens[0]));
    return [{ token: tokens[0], device }];
  }
  const hashes = await Promise.all(tokens.map((token) => tokenHash(token)));
  const rows = await accounts(c).devicesByTokenHashes(hashes);
  const byHash = new Map(rows.map((row) => [row.tokenHash, row]));
  return tokens.map((token, index) => ({ token, device: byHash.get(hashes[index]) }));
}

function writeDeviceTokens(c: Ctx, tokens: string[]): void {
  const valid = [...new Set(tokens.filter((token) => DEVICE_TOKEN_PATTERN.test(token)))].slice(
    0,
    MAX_DEVICE_TOKENS,
  );
  if (!valid.length) {
    cookie(c, "device", "", 0);
    return;
  }
  cookie(c, "device", valid.join("."), 365 * 86400);
}

function isReusableStatus(device: CookieDevice | undefined): device is CookieDevice {
  return Boolean(device && device.status !== "revoked" && device.status !== "rejected");
}

function otherUserTokens(entries: CookieDeviceEntry[], userId: string): string[] {
  return entries
    .filter((entry) => isReusableStatus(entry.device) && entry.device.userId !== userId)
    .map((entry) => entry.token);
}

export function upsertDeviceCookieToken(
  c: Ctx,
  userId: string,
  nextToken: string,
  entries: CookieDeviceEntry[],
): void {
  writeDeviceTokens(c, [nextToken, ...otherUserTokens(entries, userId)]);
}

export function promoteDeviceCookieToken(
  c: Ctx,
  userId: string,
  activeToken: string,
  entries: CookieDeviceEntry[],
): void {
  const needsCleanup = entries.some((entry) => !isReusableStatus(entry.device));
  if (entries[0]?.token === activeToken && !needsCleanup) return;
  upsertDeviceCookieToken(c, userId, activeToken, entries);
}

export function pruneUserDeviceCookieToken(
  c: Ctx,
  userId: string,
  entries: CookieDeviceEntry[],
): void {
  writeDeviceTokens(c, otherUserTokens(entries, userId));
}

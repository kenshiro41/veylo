import * as v from "valibot";
import { idSchema } from "@veylo/shared";

export const invitationHashPrefix = "#invite=";
const keyPart = /^[A-Za-z0-9_-]{43}$/;

export function parseWorkspaceInvitation(input: string) {
  const value = input.trim();
  const url = URL.canParse(value) ? new URL(value) : null;
  if (url && !isInvitationUrl(url)) return;
  const code = url ? url.hash.slice(invitationHashPrefix.length) : value;
  const [id, token, secret, ...extra] = code.split(".");
  if (
    extra.length ||
    !v.safeParse(idSchema, id).success ||
    !keyPart.test(token) ||
    !keyPart.test(secret)
  ) {
    return;
  }
  return { id, token, secret, code };
}

function isInvitationUrl(url: URL) {
  return (
    url.origin === location.origin &&
    url.pathname === "/" &&
    !url.search &&
    !url.username &&
    !url.password &&
    url.hash.startsWith(invitationHashPrefix)
  );
}

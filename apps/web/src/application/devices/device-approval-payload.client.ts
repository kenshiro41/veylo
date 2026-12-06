import * as v from "valibot";
import { encode } from "@veylo/crypto";
import { oobApprovalPayloadSchema, type OobApprovalPayload } from "@veylo/shared";

export const approvalLinkPath = "/device-approval";

export function createOobApprovalPayload(): OobApprovalPayload {
  const secret = crypto.getRandomValues(new Uint8Array(32));
  try {
    return {
      requestId: encode(crypto.getRandomValues(new Uint8Array(32))),
      secret: encode(secret),
    };
  } finally {
    secret.fill(0);
  }
}

export function formatOobApprovalPayload(origin: string, input: OobApprovalPayload) {
  const { requestId, secret } = v.parse(oobApprovalPayloadSchema, input);
  return `${origin}${approvalLinkPath}#v2.${requestId}.${secret}`;
}

// QR and link transports share the exact same format. Never navigate to a scanned URL.
export function parseOobApprovalPayload(origin: string, input: string) {
  const prefix = `${origin}${approvalLinkPath}#v2.`;
  if (input.length !== prefix.length + 87 || !input.startsWith(prefix)) return;
  const [requestId, secret] = input.slice(prefix.length).split(".");
  const parsed = v.safeParse(oobApprovalPayloadSchema, { requestId, secret });
  if (parsed.success && formatOobApprovalPayload(origin, parsed.output) === input) {
    return parsed.output;
  }
}

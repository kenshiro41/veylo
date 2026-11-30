import {
  approvalLinkPath,
  parseOobApprovalPayload,
} from "@/application/devices/device-approval-payload.client";
import { type OobApprovalPayload } from "@veylo/shared";

type ApprovalLinkReceipt =
  | { status: "ignored" }
  | { status: "invalid" }
  | { status: "blocked" }
  | { status: "ready"; payload: OobApprovalPayload };

function scrubApprovalLocation(
  location: Pick<Location, "replace">,
  history: Pick<History, "replaceState">,
) {
  try {
    history.replaceState(null, "", "/");
    return true;
  } catch {
    // The caller must stop bootstrapping even if the replacement navigation fails.
    try {
      location.replace("/");
    } catch {
      return false;
    }
    return false;
  }
}

// Invoke at the document/navigation boundary before router or monitoring startup.
// "blocked" must prevent startup. Never log the input URL or receipt payload.
export function receiveOobApprovalLink(
  location: Pick<Location, "origin" | "pathname" | "href" | "replace">,
  history: Pick<History, "replaceState">,
): ApprovalLinkReceipt {
  if (location.pathname !== approvalLinkPath) return { status: "ignored" };
  const origin = location.origin;
  const incoming = location.href;
  if (!scrubApprovalLocation(location, history)) return { status: "blocked" };
  const payload = parseOobApprovalPayload(origin, incoming);
  return payload ? { status: "ready", payload } : { status: "invalid" };
}

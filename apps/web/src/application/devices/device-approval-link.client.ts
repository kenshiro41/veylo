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
  if (location.pathname !== approvalLinkPath && !location.href.split("#")[1]?.startsWith("v2."))
    return { status: "ignored" };
  const origin = location.origin;
  const incoming = location.href;
  if (!scrubApprovalLocation(location, history)) return { status: "blocked" };
  try {
    const payload = parseOobApprovalPayload(origin, incoming);
    return payload ? { status: "ready", payload } : { status: "invalid" };
  } catch {
    return { status: "invalid" };
  }
}

type LinkReceiver = (payload: OobApprovalPayload) => void;
let pending: OobApprovalPayload | undefined;
let receiver: LinkReceiver | undefined;
let expiry: ReturnType<typeof setTimeout> | undefined;

export function clearReceivedApprovalLink() {
  clearTimeout(expiry);
  expiry = undefined;
  pending = undefined;
}

export function subscribeReceivedApprovalLink(next: LinkReceiver) {
  receiver = next;
  if (pending) {
    const payload = pending;
    clearReceivedApprovalLink();
    next(payload);
  }
  return () => {
    if (receiver === next) receiver = undefined;
  };
}

function publish(payload: OobApprovalPayload) {
  clearReceivedApprovalLink();
  if (receiver) receiver(payload);
  else {
    pending = payload;
    expiry = setTimeout(clearReceivedApprovalLink, 300_000);
  }
}

export function installApprovalLinkBoundary(onBlocked: () => void) {
  let blocked = false;
  const receive = (event?: Event) => {
    if (blocked) {
      event?.stopImmediatePropagation();
      return;
    }
    const receipt = receiveOobApprovalLink(window.location, window.history);
    if (receipt.status === "ready") publish(receipt.payload);
    if (receipt.status === "blocked") {
      blocked = true;
      event?.stopImmediatePropagation();
      clearReceivedApprovalLink();
      onBlocked();
    }
  };
  receive();
  window.addEventListener("popstate", receive, true);
  window.addEventListener("hashchange", receive, true);
  window.addEventListener("pagehide", clearReceivedApprovalLink);
  return () => blocked;
}

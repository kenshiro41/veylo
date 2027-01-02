import {
  incomingApproval,
  receiveApprovalPayload,
} from "@/application/devices/approval-secret.client";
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

type ApprovalNavigation = {
  location: Pick<Location, "origin" | "pathname" | "href" | "replace">;
  history: Pick<History, "replaceState">;
};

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
  if (location.pathname !== approvalLinkPath && !location.href.split("#")[1]?.startsWith("v2.")) {
    return { status: "ignored" };
  }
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

type LinkReceiver = (requestId: string) => void;
let pendingId: string | undefined;
let receiver: LinkReceiver | undefined;

export function clearReceivedApprovalLink() {
  if (pendingId) incomingApproval.clear(pendingId);
  pendingId = undefined;
}

export function subscribeReceivedApprovalLink(next: LinkReceiver) {
  receiver = next;
  if (pendingId && incomingApproval.current()?.payload.requestId === pendingId) {
    next(pendingId);
    pendingId = undefined;
  }
  return () => {
    if (receiver === next) receiver = undefined;
  };
}

function publish(payload: OobApprovalPayload) {
  try {
    const requestId = receiveApprovalPayload(payload);
    if (receiver) receiver(requestId);
    else pendingId = requestId;
  } catch {
    incomingApproval.clear();
    pendingId = undefined;
  }
}

export function installApprovalLinkBoundary(
  onBlocked: () => void,
  navigation: ApprovalNavigation = window,
) {
  let blocked = false;
  const receive = (event?: Event) => {
    if (blocked) {
      event?.stopImmediatePropagation();
      return;
    }
    const receipt = receiveOobApprovalLink(navigation.location, navigation.history);
    if (receipt.status === "ready") publish(receipt.payload);
    if (receipt.status === "blocked") {
      blocked = true;
      event?.stopImmediatePropagation();
      clearReceivedApprovalLink();
      incomingApproval.clear();
      onBlocked();
    }
  };
  receive();
  window.addEventListener("popstate", receive, true);
  window.addEventListener("hashchange", receive, true);
  window.addEventListener("pagehide", () => {
    clearReceivedApprovalLink();
    incomingApproval.clear();
  });
  return () => blocked;
}

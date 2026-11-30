import { installApprovalLinkBoundary } from "@/application/devices/device-approval-link.client";

// Import Start and the router only after the URL is scrubbed.
let stop: (() => void) | undefined;
const isBlocked = installApprovalLinkBoundary(() => {
  stop?.();
  document.body.replaceChildren();
});

if (!isBlocked()) {
  const { bootstrap } = await import("./client-bootstrap.client");
  if (!isBlocked()) stop = bootstrap();
}

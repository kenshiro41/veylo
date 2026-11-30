import { installApprovalLinkBoundary } from "@/application/devices/device-approval-link.client";

// Deliberately import Start, router and application modules only after the URL is scrubbed.
let stop: (() => void) | undefined;
const isBlocked = installApprovalLinkBoundary(() => {
  stop?.();
  document.body?.replaceChildren();
});

if (!isBlocked()) {
  void import("./client-bootstrap.client").then(({ bootstrap }) => {
    if (!isBlocked()) stop = bootstrap();
  });
}

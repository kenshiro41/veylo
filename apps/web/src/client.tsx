import { installApprovalLinkBoundary } from "@/application/devices/device-approval-link.client";

// Import Start and the router only after the URL is scrubbed.
let stop: (() => void) | undefined;
const isBlocked = installApprovalLinkBoundary(() => {
  stop?.();
  document.body.replaceChildren();
});

if (location.pathname.startsWith("/s/")) {
  const id = location.pathname.slice(3);
  const fragment = location.hash.slice(1);
  history.replaceState(null, "", location.pathname);
  document.body.replaceChildren();
  window.addEventListener("hashchange", () => location.reload());
  const { showShare } = await import("./ui/editor/editor-entry.client");
  await showShare(id, fragment);
} else if (!isBlocked()) {
  const { bootstrap } = await import("./client-bootstrap.client");
  if (!isBlocked()) stop = bootstrap();
}

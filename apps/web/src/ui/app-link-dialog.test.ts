import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { type AppLink } from "@/application/app-link.client";
import { AppLinkDialog } from "@/ui/app-link-dialog.client";

type DialogActions = { close: () => void; devices: () => void };
type InvitationProps = DialogActions & { invitation: string };
type ApprovalProps = DialogActions & { id: string; request?: string };

vi.mock("@/ui/workspaces/workspace-invitation.client", () => ({
  WorkspaceInvitationDialog: (props: InvitationProps) =>
    createElement(
      "div",
      null,
      props.invitation,
      createElement("button", { onClick: props.close }, "Close invitation"),
      createElement("button", { onClick: props.devices }, "Devices"),
    ),
}));
vi.mock("@/ui/devices/device-approval.client", () => ({
  DeviceApprovalDialog: (props: ApprovalProps) =>
    createElement(
      "div",
      null,
      props.id,
      props.request,
      createElement("button", { onClick: props.close }, "Close device"),
      createElement("button", { onClick: props.devices }, "Devices"),
    ),
}));
vi.mock("@/ui/devices/oob-approval-review.client", () => ({
  OobApprovalLinkDialog: (props: { requestId: string; close: () => void }) =>
    createElement(
      "div",
      null,
      props.requestId,
      createElement("button", { onClick: props.close }, "Close review"),
    ),
}));

let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  flushSync(() => root.unmount());
  container.remove();
});

function renderLink(link: AppLink) {
  const close = vi.fn();
  const devices = vi.fn();
  flushSync(() => root.render(createElement(AppLinkDialog, { link, close, devices })));
  return { close, devices };
}

it("forwards the workspace invitation and callbacks", async () => {
  const link: AppLink = { kind: "workspace-invitation", code: "invitation-code" };
  const { close, devices } = renderLink(link);
  expect(container.textContent).toContain("invitation-code");
  await page.getByRole("button", { name: "Devices" }).click();
  await page.getByRole("button", { name: "Close invitation" }).click();
  expect(close).toHaveBeenCalledTimes(1);
  expect(devices).toHaveBeenCalledTimes(1);
});

it.for([
  { request: undefined, expected: false },
  { request: "approval-request", expected: true },
])("forwards device approval data %j", async ({ request, expected }) => {
  const link: AppLink = { kind: "device-approval", deviceId: "device-id", request };
  const { close, devices } = renderLink(link);
  expect(container.textContent).toContain("device-id");
  expect(container.textContent.includes("approval-request")).toBe(expected);
  await page.getByRole("button", { name: "Devices" }).click();
  await page.getByRole("button", { name: "Close device" }).click();
  expect(close).toHaveBeenCalledTimes(1);
  expect(devices).toHaveBeenCalledTimes(1);
});

it("forwards the out-of-band approval request and close callback", async () => {
  const { close, devices } = renderLink({ kind: "oob-approval", requestId: "review-id" });
  expect(container.textContent).toContain("review-id");
  await page.getByRole("button", { name: "Close review" }).click();
  expect(close).toHaveBeenCalledTimes(1);
  expect(devices).not.toHaveBeenCalled();
});

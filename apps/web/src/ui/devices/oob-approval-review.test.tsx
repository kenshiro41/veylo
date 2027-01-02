import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vite-plus/test";
import {
  incomingApproval,
  receiveApprovalPayload,
} from "@/application/devices/approval-secret.client";
import { createOobApprovalPayload } from "@/application/devices/device-approval-payload.client";
import { signApprovalRequest } from "@veylo/crypto";
import { type Device, requireValue } from "@veylo/shared";
import { OobApprovalLinkDialog, OobApprovalReview } from "./oob-approval-review.client";

const fixture = vi.hoisted(() => ({
  userId: crypto.randomUUID(),
  deviceId: crypto.randomUUID(),
  approveDevice: vi.fn(),
  listDevices: vi.fn<() => Promise<Device[]>>(),
}));

vi.mock("@/application/vault.client", () => ({
  useVault: (select: (state: { session: { userId: string } | null }) => unknown) =>
    select({ session: { userId: fixture.userId } }),
  approveDevice: fixture.approveDevice,
  listDevicesAndRememberRevocations: fixture.listDevices,
}));

function makeDevice(status: Device["status"] = "pending"): Device {
  return {
    id: fixture.deviceId,
    name: "iPhone Safari",
    status,
    createdAt: 1000,
    lastSeenAt: 1000,
    keyFingerprint: "B".repeat(42) + "A",
    sessionCount: 1,
  };
}

function makeApprovalRequest(requestId: string, userId = fixture.userId) {
  const issuedAt = Date.now() - 1000;
  return {
    version: 2 as const,
    method: "oob" as const,
    requestId,
    userId,
    targetDeviceId: fixture.deviceId,
    targetSignPublicKey: "A".repeat(40),
    targetEncryptPublicKey: "A".repeat(40),
    targetFingerprint: "B".repeat(42) + "A",
    issuedAt,
    expiresAt: issuedAt + 300_000,
  };
}

afterEach(() => {
  incomingApproval.clear();
  fixture.approveDevice.mockReset();
  fixture.listDevices.mockReset();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("verifies MAC, displays target device, approves it, and invalidates device queries", async () => {
  const payload = createOobApprovalPayload();
  receiveApprovalPayload(payload);
  const request = makeApprovalRequest(payload.requestId);
  const requestMac = await signApprovalRequest(payload.secret, request);
  const target = makeDevice("pending");
  fixture.listDevices.mockResolvedValue([target]);
  fixture.approveDevice.mockResolvedValue(undefined);
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json({ request, requestMac })),
  );

  const queryClient = new QueryClient();
  const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries");
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    flushSync(() =>
      root.render(
        <QueryClientProvider client={queryClient}>
          <OobApprovalLinkDialog requestId={payload.requestId} close={vi.fn()} />
        </QueryClientProvider>,
      ),
    );
    await vi.waitFor(() => {
      expect(host.textContent).toContain("iPhone Safari");
    });
    const approveButton = requireValue(
      [...host.querySelectorAll("button")].find((b) => b.textContent === "この端末を承認"),
    );
    expect(approveButton.disabled).toBe(false);
    flushSync(() => approveButton.click());
    await vi.waitFor(() => {
      expect(host.textContent).toContain("端末を承認しました");
    });
    expect(fixture.approveDevice).toHaveBeenCalledExactlyOnceWith(target, payload);
    expect(invalidateSpy).toHaveBeenCalledTimes(1);
    expect(incomingApproval.current()).toBeUndefined();
  } finally {
    root.unmount();
    host.remove();
    queryClient.clear();
  }
});

it("shows expired notice when no active approval matches or MAC verification fails", async () => {
  const queryClient = new QueryClient();
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    flushSync(() =>
      root.render(
        <QueryClientProvider client={queryClient}>
          <OobApprovalReview requestId={"D".repeat(42) + "A"} close={vi.fn()} />
        </QueryClientProvider>,
      ),
    );
    expect(host.textContent).toContain("承認リクエストの有効期限が切れました");

    const payload = createOobApprovalPayload();
    receiveApprovalPayload(payload);
    const wrongAccountReq = makeApprovalRequest(payload.requestId, crypto.randomUUID());
    const wrongAccountMac = await signApprovalRequest(payload.secret, wrongAccountReq);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ request: wrongAccountReq, requestMac: wrongAccountMac })),
    );
    flushSync(() =>
      root.render(
        <QueryClientProvider client={queryClient}>
          <OobApprovalReview requestId={payload.requestId} close={vi.fn()} />
        </QueryClientProvider>,
      ),
    );
    await vi.waitFor(() => {
      expect(host.textContent).toContain("承認リクエストの有効期限が切れました");
    });
  } finally {
    root.unmount();
    host.remove();
    queryClient.clear();
  }
});

it("shows not-found notice when target device is missing from device list", async () => {
  const payload = createOobApprovalPayload();
  receiveApprovalPayload(payload);
  const request = makeApprovalRequest(payload.requestId);
  const requestMac = await signApprovalRequest(payload.secret, request);
  fixture.listDevices.mockResolvedValue([]);
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json({ request, requestMac })),
  );

  const queryClient = new QueryClient();
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    flushSync(() =>
      root.render(
        <QueryClientProvider client={queryClient}>
          <OobApprovalReview requestId={payload.requestId} close={vi.fn()} />
        </QueryClientProvider>,
      ),
    );
    await vi.waitFor(() => {
      expect(host.textContent).toContain("承認対象の端末が見つかりません");
    });
  } finally {
    root.unmount();
    host.remove();
    queryClient.clear();
  }
});

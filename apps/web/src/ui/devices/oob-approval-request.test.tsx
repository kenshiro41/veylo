import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vite-plus/test";
import {
  createOobApprovalPayload,
  formatOobApprovalPayload,
} from "@/application/devices/device-approval-payload.client";
import { runtime } from "@/application/vault-runtime.client";
import { requireValue } from "@veylo/shared";
import { OobApprovalRequest } from "./oob-approval-request.client";

type MockVaultState = {
  approvalRequest: { method: string; nonce: string; manualSelected?: boolean } | null;
  session: { approved: boolean; deviceId: string } | null;
};

const fixture = vi.hoisted(() => ({
  state: {
    approvalRequest: null as MockVaultState["approvalRequest"],
    session: { approved: false, deviceId: "dev-1" },
  },
  startOobApproval: vi.fn<(auto?: boolean) => Promise<void>>(),
  confirmDeviceApproval: vi.fn<(code: string) => Promise<void>>(),
  report: vi.fn(),
  online: true,
}));

vi.mock("@/application/vault.client", () => ({
  useVault: (select: (state: MockVaultState) => unknown) => select(fixture.state),
  startOobApproval: fixture.startOobApproval,
  confirmDeviceApproval: fixture.confirmDeviceApproval,
  report: fixture.report,
}));

vi.mock("@/ui/hooks/use-online-status", () => ({
  useOnlineStatus: () => fixture.online,
}));

function findButton(root: ParentNode, label: string) {
  return requireValue(
    [...root.querySelectorAll("button")].find((b) => b.textContent.includes(label)),
  );
}

afterEach(() => {
  runtime.oobApprovalOwner.clear();
  fixture.state.approvalRequest = null;
  fixture.state.session = { approved: false, deviceId: "dev-1" };
  fixture.online = true;
  fixture.startOobApproval.mockReset();
  fixture.confirmDeviceApproval.mockReset();
  fixture.report.mockReset();
  vi.restoreAllMocks();
});

it("shows offline notice, auto-starts when eligible, and handles tab-mismatch restart", async () => {
  fixture.online = false;
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    flushSync(() => root.render(<OobApprovalRequest />));
    expect(host.textContent).toContain("インターネット接続が必要です");

    // Eligible for automatic OOB start (online + non-oob non-manual request)
    fixture.online = true;
    fixture.state.approvalRequest = { method: "manual", nonce: "n1", manualSelected: false };
    fixture.startOobApproval.mockResolvedValue();
    flushSync(() => root.render(<OobApprovalRequest />));
    await vi.waitFor(() => {
      expect(fixture.startOobApproval).toHaveBeenCalledExactlyOnceWith(true);
    });
    expect(host.textContent).toContain("承認QRコードを表示");

    // OOB request exists on server but secret is in another tab
    fixture.state.approvalRequest = { method: "oob", nonce: "other-nonce" };
    flushSync(() => root.render(<OobApprovalRequest />));
    expect(host.textContent).toContain("QRコードを表示したタブで承認を続けてください");
    flushSync(() => findButton(host, "QRコードを作り直す").click());
    await vi.waitFor(() => {
      expect(fixture.startOobApproval).toHaveBeenCalledTimes(2);
    });
  } finally {
    root.unmount();
    host.remove();
  }
});

it("renders the QR image, copies the approval link, and confirms with passkey once approved", async () => {
  const payload = createOobApprovalPayload();
  runtime.oobApprovalOwner.publish({
    request: {
      version: 2,
      method: "oob",
      requestId: payload.requestId,
      userId: crypto.randomUUID(),
      targetDeviceId: crypto.randomUUID(),
      targetSignPublicKey: "A".repeat(40),
      targetEncryptPublicKey: "A".repeat(40),
      targetFingerprint: "B".repeat(42) + "A",
      issuedAt: 1_000_000,
      expiresAt: 1_300_000,
    },
    payload,
    deadline: performance.now() + 60_000,
  });
  fixture.state.approvalRequest = { method: "oob", nonce: payload.requestId };
  fixture.state.session = { approved: false, deviceId: "dev-1" };
  fixture.confirmDeviceApproval.mockResolvedValue();

  const writeText = vi.fn(async () => {});
  const originalClipboard = navigator.clipboard;
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText },
  });

  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    flushSync(() => root.render(<OobApprovalRequest />));
    await vi.waitFor(() => {
      const img = host.querySelector<HTMLImageElement>("img");
      expect(img?.alt).toBe("新しい端末の承認QRコード");
      expect(img?.src).toMatch(/^data:image\//);
    });

    flushSync(() => findButton(host, "承認リンクをコピー").click());
    await vi.waitFor(() => {
      expect(host.textContent).toContain("承認リンクをコピーしました");
    });
    expect(writeText).toHaveBeenCalledExactlyOnceWith(
      formatOobApprovalPayload(location.origin, payload),
    );

    // Once approved, switches to Passkey confirm button
    fixture.state.session = { approved: true, deviceId: "dev-1" };
    flushSync(() => root.render(<OobApprovalRequest />));
    flushSync(() => findButton(host, "パスキーで開く").click());
    await vi.waitFor(() => {
      expect(fixture.confirmDeviceApproval).toHaveBeenCalledExactlyOnceWith("");
    });
  } finally {
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: originalClipboard,
    });
    root.unmount();
    host.remove();
  }
});

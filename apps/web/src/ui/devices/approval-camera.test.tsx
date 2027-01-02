import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { incomingApproval } from "@/application/devices/approval-secret.client";
import { createOobApprovalPayload } from "@/application/devices/device-approval-payload.client";
import { type OobApprovalPayload, requireValue } from "@veylo/shared";
import { ApprovalCamera } from "./approval-camera.client";

const fixture = vi.hoisted(() => ({
  state: {
    session: { userId: "u1", deviceId: "d1" },
    phase: "open",
  },
  scanApprovalCamera:
    vi.fn<(video: HTMLVideoElement, signal: AbortSignal) => Promise<OobApprovalPayload>>(),
}));

vi.mock("@/application/vault.client", () => ({
  useVault: (select: (state: typeof fixture.state) => unknown) => select(fixture.state),
}));

vi.mock("@/application/devices/device-approval-camera.client", () => ({
  scanApprovalCamera: fixture.scanApprovalCamera,
}));

vi.mock("./oob-approval-review.client", () => ({
  OobApprovalReview: ({ requestId, close }: { requestId: string; close: () => void }) => (
    <div>
      <span>review:{requestId}</span>
      <button type="button" onClick={close}>
        閉じる
      </button>
    </div>
  ),
}));

function findButton(root: ParentNode, label: string) {
  return requireValue(
    [...root.querySelectorAll("button")].find((b) => b.textContent.includes(label)),
  );
}

afterEach(() => {
  incomingApproval.clear();
  fixture.state.session = { userId: "u1", deviceId: "d1" };
  fixture.state.phase = "open";
  fixture.scanApprovalCamera.mockReset();
});

it("renders nothing when locked or signed out", () => {
  fixture.state.phase = "locked";
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    flushSync(() => root.render(<ApprovalCamera />));
    expect(host.innerHTML).toBe("");
  } finally {
    root.unmount();
    host.remove();
  }
});

it("scans a QR payload into OobApprovalReview, clears on close or lock, and reports scan errors", async () => {
  const payload = createOobApprovalPayload();
  const pendingScan = Promise.withResolvers<OobApprovalPayload>();
  fixture.scanApprovalCamera
    .mockRejectedValueOnce(new Error("camera denied"))
    .mockResolvedValueOnce(payload)
    .mockReturnValueOnce(pendingScan.promise);

  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    flushSync(() => root.render(<ApprovalCamera />));

    // Error state
    flushSync(() => findButton(host, "承認QRコードを読み取る").click());
    await vi.waitFor(() => {
      expect(host.textContent).toContain("カメラで読み取れませんでした");
    });

    // Successful scan opens review, close clears incoming approval
    flushSync(() => findButton(host, "承認QRコードを読み取る").click());
    await vi.waitFor(() => {
      expect(host.textContent).toContain(`review:${payload.requestId}`);
    });
    flushSync(() => findButton(host, "閉じる").click());
    expect(incomingApproval.current()).toBeUndefined();
    expect(host.textContent).toContain("承認QRコードを読み取る");

    // In-flight scan aborted by veylo:locked event
    flushSync(() => findButton(host, "承認QRコードを読み取る").click());
    expect(host.textContent).toContain("読み取りを停止");
    flushSync(() => window.dispatchEvent(new Event("veylo:locked")));
    expect(host.textContent).toContain("承認QRコードを読み取る");
  } finally {
    pendingScan.resolve(payload);
    root.unmount();
    host.remove();
  }
});

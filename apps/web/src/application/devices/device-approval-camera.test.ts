import { expect, it, vi } from "vite-plus/test";
import { openApprovalCamera } from "./device-approval-camera.client";

it("stops every camera track when permission resolves after ownership was lost", async () => {
  const original = navigator.mediaDevices;
  const first = vi.fn();
  const second = vi.fn();
  let resolve!: (stream: MediaStream) => void;
  const pending = new Promise<MediaStream>((done) => {
    resolve = done;
  });
  const getUserMedia = vi.fn(() => pending);
  Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: { getUserMedia } });
  try {
    const owner = new AbortController();
    const result = openApprovalCamera(owner.signal);
    owner.abort();
    resolve({ getTracks: () => [{ stop: first }, { stop: second }] } as unknown as MediaStream);
    await expect(result).rejects.toMatchObject({ name: "AbortError" });
    expect(first).toHaveBeenCalledOnce();
    expect(second).toHaveBeenCalledOnce();
  } finally {
    Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: original });
  }
});

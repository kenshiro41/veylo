import { expect, it, vi } from "vite-plus/test";
import { openApprovalCamera } from "./device-approval-camera.client";

it("stops every camera track when permission resolves after ownership was lost", async () => {
  const original = navigator.mediaDevices;
  const canvas = document.createElement("canvas");
  const first = canvas.captureStream().getVideoTracks()[0];
  const second = canvas.captureStream().getVideoTracks()[0];
  const stream = new MediaStream([first, second]);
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
    resolve(stream);
    await expect(result).rejects.toMatchObject({ name: "AbortError" });
    expect(first.readyState).toBe("ended");
    expect(second.readyState).toBe("ended");
  } finally {
    first.stop();
    second.stop();
    Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: original });
  }
});

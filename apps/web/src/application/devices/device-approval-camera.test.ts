import qrGenerator from "qrcode-generator";
import { expect, it, vi } from "vite-plus/test";
import { openApprovalCamera, scanApprovalCamera } from "./device-approval-camera.client";
import {
  createOobApprovalPayload,
  formatOobApprovalPayload,
} from "./device-approval-payload.client";

function renderQrCanvas(text: string): HTMLCanvasElement {
  const qr = qrGenerator(0, "M");
  qr.addData(text);
  qr.make();
  const count = qr.getModuleCount();
  const scale = 6;
  const margin = 4;
  const size = (count + margin * 2) * scale;
  const canvas = document.createElement("canvas");
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("2d context unavailable");
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, size, size);
  ctx.fillStyle = "#000000";
  for (let row = 0; row < count; row += 1) {
    for (let col = 0; col < count; col += 1) {
      if (qr.isDark(row, col)) {
        ctx.fillRect((col + margin) * scale, (row + margin) * scale, scale, scale);
      }
    }
  }
  return canvas;
}

function makeFakeVideo(source: HTMLCanvasElement, readyFrames = 0) {
  const video = document.createElement("video");
  let reads = 0;
  Object.defineProperty(video, "readyState", {
    configurable: true,
    get: () => {
      reads += 1;
      return reads <= readyFrames ? 1 : 4;
    },
  });
  Object.defineProperty(video, "videoWidth", { configurable: true, value: source.width });
  Object.defineProperty(video, "videoHeight", { configurable: true, value: source.height });
  vi.spyOn(video, "play").mockResolvedValue();
  const sourceCtx = source.getContext("2d");
  if (!sourceCtx) throw new Error("2d context unavailable");
  const imageData = sourceCtx.getImageData(0, 0, source.width, source.height);
  const drawSpy = vi
    .spyOn(CanvasRenderingContext2D.prototype, "drawImage")
    .mockImplementation(() => {});
  const dataSpy = vi
    .spyOn(CanvasRenderingContext2D.prototype, "getImageData")
    .mockReturnValue(imageData);
  return {
    video,
    restore: () => {
      drawSpy.mockRestore();
      dataSpy.mockRestore();
    },
  };
}

it("stops every camera track when permission resolves after ownership was lost", async () => {
  const original = navigator.mediaDevices;
  const canvas = document.createElement("canvas");
  const first = canvas.captureStream().getVideoTracks()[0];
  const second = canvas.captureStream().getVideoTracks()[0];
  const stream = new MediaStream([first, second]);
  let resolve!: (stream: MediaStream) => void;
  const getUserMedia = vi.fn(
    () =>
      new Promise<MediaStream>((next) => {
        resolve = next;
      }),
  );
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: { getUserMedia },
  });
  try {
    const controller = new AbortController();
    const pending = openApprovalCamera(controller.signal);
    controller.abort();
    resolve(stream);
    await expect(pending).rejects.toThrow("abort");
    expect(first.readyState).toBe("ended");
    expect(second.readyState).toBe("ended");
  } finally {
    first.stop();
    second.stop();
    Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: original });
  }
});

it("scans and decodes a valid approval QR code from the camera video stream", async () => {
  const original = navigator.mediaDevices;
  const payload = createOobApprovalPayload();
  const qrUrl = formatOobApprovalPayload(location.origin, payload);
  const qrCanvas = renderQrCanvas(qrUrl);
  const stream = qrCanvas.captureStream();
  const [track] = stream.getVideoTracks();
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: { getUserMedia: vi.fn(async () => stream) },
  });
  const { video, restore } = makeFakeVideo(qrCanvas, 1);
  try {
    const result = await scanApprovalCamera(video, new AbortController().signal);
    expect(result).toStrictEqual(payload);
    expect(track.readyState).toBe("ended");
    expect(video.srcObject).toBeNull();
  } finally {
    restore();
    track.stop();
    Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: original });
  }
});

it("rejects non-approval QR codes with a clear message", async () => {
  const original = navigator.mediaDevices;
  const qrCanvas = renderQrCanvas("https://example.com/not-veylo");
  const stream = qrCanvas.captureStream();
  const [track] = stream.getVideoTracks();
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: { getUserMedia: vi.fn(async () => stream) },
  });
  const { video, restore } = makeFakeVideo(qrCanvas, 0);
  try {
    await expect(scanApprovalCamera(video, new AbortController().signal)).rejects.toThrow(
      "Veyloの承認QRコードを読み取ってください",
    );
    expect(track.readyState).toBe("ended");
  } finally {
    restore();
    track.stop();
    Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: original });
  }
});

it("aborts cleanly while scanning blank frames and stops camera tracks", async () => {
  const original = navigator.mediaDevices;
  const blank = document.createElement("canvas");
  blank.width = 64;
  blank.height = 64;
  const stream = blank.captureStream();
  const [track] = stream.getVideoTracks();
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: { getUserMedia: vi.fn(async () => stream) },
  });
  const { video, restore } = makeFakeVideo(blank, 0);
  const controller = new AbortController();
  try {
    const scanPromise = scanApprovalCamera(video, controller.signal);
    setTimeout(() => controller.abort(), 30);
    await expect(scanPromise).rejects.toThrow("abort");
    expect(track.readyState).toBe("ended");
  } finally {
    restore();
    track.stop();
    Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: original });
  }
});

it("throws when video.play fails or 2d canvas context is unavailable", async () => {
  const original = navigator.mediaDevices;
  const blank = document.createElement("canvas");
  blank.width = 64;
  blank.height = 64;
  const stream = blank.captureStream();
  const [track] = stream.getVideoTracks();
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: { getUserMedia: vi.fn(async () => stream) },
  });
  const video = document.createElement("video");
  vi.spyOn(video, "play").mockRejectedValue(new Error("play blocked"));
  try {
    await expect(scanApprovalCamera(video, new AbortController().signal)).rejects.toThrow(
      "play blocked",
    );
    expect(track.readyState).toBe("ended");
  } finally {
    track.stop();
    Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: original });
  }

  const stream2 = blank.captureStream();
  const [track2] = stream2.getVideoTracks();
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: { getUserMedia: vi.fn(async () => stream2) },
  });
  const video2 = document.createElement("video");
  Object.defineProperty(video2, "readyState", { configurable: true, value: 4 });
  Object.defineProperty(video2, "videoWidth", { configurable: true, value: 64 });
  Object.defineProperty(video2, "videoHeight", { configurable: true, value: 64 });
  vi.spyOn(video2, "play").mockResolvedValue();
  const ctxSpy = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
  try {
    await expect(scanApprovalCamera(video2, new AbortController().signal)).rejects.toThrow(
      "カメラ画像を取得できません",
    );
  } finally {
    ctxSpy.mockRestore();
    track2.stop();
    Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: original });
  }
});

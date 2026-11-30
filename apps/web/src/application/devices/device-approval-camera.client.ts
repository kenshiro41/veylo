import jsQR from "jsqr";
import { parseOobApprovalPayload } from "./device-approval-payload.client";

function stopTracks(stream: MediaStream) {
  for (const track of stream.getTracks()) track.stop();
}

export async function openApprovalCamera(signal: AbortSignal) {
  signal.throwIfAborted();
  const stream = await navigator.mediaDevices.getUserMedia({
    video: { facingMode: { ideal: "environment" } },
    audio: false,
  });
  if (signal.aborted) {
    stopTracks(stream);
    signal.throwIfAborted();
  }
  return stream;
}

function nextFrame(signal: AbortSignal) {
  return new Promise<void>((resolve) => {
    const finish = () => {
      cancelAnimationFrame(frame);
      signal.removeEventListener("abort", finish);
      resolve();
    };
    const frame = requestAnimationFrame(finish);
    signal.addEventListener("abort", finish, { once: true });
    if (signal.aborted) finish();
  });
}

function decodeFrame(video: HTMLVideoElement, canvas: HTMLCanvasElement) {
  if (video.readyState < 2 || !video.videoWidth || !video.videoHeight) return;
  const scale = Math.min(1, 960 / Math.max(video.videoWidth, video.videoHeight));
  canvas.width = Math.max(1, Math.floor(video.videoWidth * scale));
  canvas.height = Math.max(1, Math.floor(video.videoHeight * scale));
  const context = canvas.getContext("2d", { willReadFrequently: true });
  if (!context) throw new Error("カメラ画像を取得できません");
  context.drawImage(video, 0, 0, canvas.width, canvas.height);
  const frame = context.getImageData(0, 0, canvas.width, canvas.height);
  return jsQR(frame.data, frame.width, frame.height)?.data;
}

function requireApprovalPayload(text: string) {
  const payload = parseOobApprovalPayload(location.origin, text);
  if (!payload) throw new Error("Veyloの承認QRコードを読み取ってください");
  return payload;
}

export async function scanApprovalCamera(video: HTMLVideoElement, signal: AbortSignal) {
  const stream = await openApprovalCamera(signal);
  const stop = () => {
    stopTracks(stream);
    if (video.srcObject === stream) video.srcObject = null;
  };
  signal.addEventListener("abort", stop, { once: true });
  try {
    signal.throwIfAborted();
    video.srcObject = stream;
    await video.play();
    const canvas = document.createElement("canvas");
    while (!signal.aborted) {
      await nextFrame(signal);
      signal.throwIfAborted();
      const text = decodeFrame(video, canvas);
      signal.throwIfAborted();
      if (text) return requireApprovalPayload(text);
    }
    signal.throwIfAborted();
    throw new Error("カメラを停止しました");
  } finally {
    signal.removeEventListener("abort", stop);
    stop();
  }
}

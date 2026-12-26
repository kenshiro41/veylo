import jsQR from "jsqr";
import { expect, it } from "vite-plus/test";
import {
  createOobApprovalPayload,
  formatOobApprovalPayload,
} from "./devices/device-approval-payload.client";
import { createQrCodeDataUrl } from "./qr-code.client";

it("generates a readable QR code preserving the complete approval link", async () => {
  const payload = formatOobApprovalPayload("https://veylo.example", createOobApprovalPayload());
  const image = new Image();
  image.src = createQrCodeDataUrl(payload);
  await image.decode();

  const canvas = document.createElement("canvas");
  canvas.width = image.naturalWidth;
  canvas.height = image.naturalHeight;
  const context = canvas.getContext("2d");
  if (!context) throw new Error("Canvas 2D context is unavailable");
  context.drawImage(image, 0, 0);
  const frame = context.getImageData(0, 0, canvas.width, canvas.height);
  expect(jsQR(frame.data, frame.width, frame.height)?.data).toBe(payload);
});

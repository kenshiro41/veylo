import { expect, it, vi } from "vite-plus/test";
import { MAX_ATTACHMENT_BYTES } from "@/application/attachments/attachment-file";
import { prepareAttachmentFile } from "@/application/attachments/attachment-file.client";
import {
  attachmentPdfUrl,
  inspectAttachment,
  lockVault,
  openVault,
  releaseAttachmentUrl,
  uploadAttachment,
} from "@/application/vault.client";
import { createItem } from "../../../../../packages/core/src/index";
import { currentDb, initial, registerFixtureHooks } from "../../../../../tests/vault.fixture";

registerFixtureHooks();

function abortOnStage(controller: AbortController, target: string) {
  return (stage: string) => {
    if (stage === target) controller.abort();
  };
}

async function createCanvasPngFile(width: number, height: number, name: string): Promise<File> {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Canvas 2D unavailable");
  const imageData = ctx.createImageData(width, height);
  const data = imageData.data;
  let state = 0x12345678;
  for (let i = 0; i < data.length; i += 4) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    data[i] = state & 0xff;
    data[i + 1] = (state >>> 8) & 0xff;
    data[i + 2] = (state >>> 16) & 0xff;
    data[i + 3] = 255;
  }
  ctx.putImageData(imageData, 0, 0);
  const blob = await new Promise<Blob>((resolve, reject) =>
    canvas.toBlob(
      (value) => (value ? resolve(value) : reject(new Error("toBlob failed"))),
      "image/png",
    ),
  );
  canvas.width = 0;
  canvas.height = 0;
  return new File([blob], name, { type: "image/png" });
}

it("keeps small standard images untouched, classifies SVG/PDF as file, and rejects oversized non-images or GIFs", async () => {
  const smallPng = await createCanvasPngFile(16, 16, "small.png");
  const preparedPng = await prepareAttachmentFile(smallPng);
  expect(preparedPng.file).toBe(smallPng);
  expect(preparedPng.blockType).toBe("image");
  expect(preparedPng.converted).toBe(false);

  const svg = new File(
    ['<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'],
    "icon.svg",
    {
      type: "image/svg+xml",
    },
  );
  const preparedSvg = await prepareAttachmentFile(svg);
  expect(preparedSvg.blockType).toBe("file");
  expect(preparedSvg.converted).toBe(false);

  const oversizedPdf = new File([new Uint8Array(MAX_ATTACHMENT_BYTES + 1)], "huge.pdf", {
    type: "application/pdf",
  });
  await expect(prepareAttachmentFile(oversizedPdf)).rejects.toThrow("5MBまで");

  const oversizedGifHeader = new TextEncoder().encode("GIF89a");
  const oversizedGifBytes = new Uint8Array(MAX_ATTACHMENT_BYTES + 16);
  oversizedGifBytes.set(oversizedGifHeader, 0);
  const oversizedGif = new File([oversizedGifBytes], "anim.gif", { type: "image/gif" });
  await expect(prepareAttachmentFile(oversizedGif)).rejects.toThrow("GIF画像は5MBまで");
});

it("explicitly reports unsupported HEIC/HEIF files without silent broken uploads or network calls", async () => {
  const fetchSpy = vi.spyOn(globalThis, "fetch");
  try {
    const heicBytes = new TextEncoder().encode("\x00\x00\x00\x18ftypheic\x00\x00\x00\x00invalid");
    const heic = new File([heicBytes], "IMG_0001.HEIC", { type: "image/heic" });
    await expect(prepareAttachmentFile(heic)).rejects.toThrow("HEIC/HEIF");
    expect(fetchSpy).not.toHaveBeenCalled();
  } finally {
    fetchSpy.mockRestore();
  }
});

it("locally downscales oversized raster images to <= 5MB without any network request", async () => {
  const fetchSpy = vi.spyOn(globalThis, "fetch");
  try {
    // High-entropy noise PNG > 5MB that compresses well as resized JPEG locally.
    const bigPng = await createCanvasPngFile(1600, 1400, "huge-photo.png");
    expect(bigPng.size).toBeGreaterThan(MAX_ATTACHMENT_BYTES);
    const stages: string[] = [];
    const prepared = await prepareAttachmentFile(bigPng, {
      onStage: (stage) => stages.push(stage),
    });
    expect(stages).toStrictEqual(["validating", "converting"]);
    expect(prepared.blockType).toBe("image");
    expect(prepared.converted).toBe(true);
    expect(prepared.finalSize).toBeLessThanOrEqual(MAX_ATTACHMENT_BYTES);
    expect(prepared.file.type).toBe("image/jpeg");
    expect(prepared.file.name).toBe("huge-photo.jpg");
    expect(prepared.notice).toContain("端末内で縮小");
    expect(fetchSpy).not.toHaveBeenCalled();
  } finally {
    fetchSpy.mockRestore();
  }
});

it("aborts uploadAttachment cleanly without leaving orphan IndexedDB rows", async () => {
  const item = createItem();
  const controller = new AbortController();
  controller.abort();
  await expect(
    uploadAttachment(new File(["secret"], "abort.txt"), item, { signal: controller.signal }),
  ).rejects.toMatchObject({ name: "AbortError" });
  expect(await currentDb().attachments.count()).toBe(0);

  // Abort mid-encrypt before IndexedDB write.
  const midController = new AbortController();
  await expect(
    uploadAttachment(new File(["secret2"], "abort2.txt"), item, {
      signal: midController.signal,
      onStage: abortOnStage(midController, "encrypting"),
    }),
  ).rejects.toMatchObject({ name: "AbortError" });
  expect(await currentDb().attachments.count()).toBe(0);
});

it("verifies %PDF- magic bytes on inspectAttachment/attachmentPdfUrl, blocks spoofed HTML PDFs, and revokes URLs on lock", async () => {
  const item = createItem();
  const pdfRef = await uploadAttachment(
    new File(["%PDF-1.7\n1 0 obj<<>>endobj\n%%EOF"], "manual.pdf", { type: "application/pdf" }),
    item,
  );
  const spoofRef = await uploadAttachment(
    new File(["<!doctype html><script>alert(1)</script>"], "evil.pdf", {
      type: "application/pdf",
    }),
    item,
  );

  const inspectedPdf = await inspectAttachment(pdfRef);
  expect(inspectedPdf.format).toStrictEqual({ kind: "pdf", pdfVersion: "1.7" });
  expect(inspectedPdf.synced).toBe(false);
  expect(inspectedPdf.size).toBeGreaterThan(10);
  expect(inspectedPdf.downloadUrl).toMatch(/^blob:/u);

  const viewerUrl = await attachmentPdfUrl(pdfRef);
  expect(viewerUrl).toMatch(/^blob:/u);

  const inspectedSpoof = await inspectAttachment(spoofRef);
  expect(inspectedSpoof.format).toStrictEqual({ kind: "html" });
  await expect(attachmentPdfUrl(spoofRef)).rejects.toThrow("PDF形式として確認できませんでした");

  await expect(inspectAttachment("https://evil.example/a.pdf")).rejects.toThrow("外部ファイル");
  await expect(attachmentPdfUrl("https://evil.example/a.pdf")).rejects.toThrow("外部ファイル");

  const revokeSpy = vi.spyOn(URL, "revokeObjectURL");
  try {
    releaseAttachmentUrl(inspectedPdf.downloadUrl);
    await lockVault();
    expect(revokeSpy).toHaveBeenCalledWith(inspectedPdf.downloadUrl);
    expect(revokeSpy).toHaveBeenCalledWith(viewerUrl);
    expect(revokeSpy).toHaveBeenCalledWith(inspectedSpoof.downloadUrl);
  } finally {
    revokeSpy.mockRestore();
  }

  await openVault(initial.recoveryKey);
  const reopened = await inspectAttachment(pdfRef);
  expect(reopened.format).toStrictEqual({ kind: "pdf", pdfVersion: "1.7" });
  releaseAttachmentUrl(reopened.downloadUrl);
});

it("aborts prepareAttachmentFile when signalled and preserves video/audio pass-through", async () => {
  const controller = new AbortController();
  controller.abort();
  const smallPng = await createCanvasPngFile(8, 8, "abort.png");
  await expect(
    prepareAttachmentFile(smallPng, { signal: controller.signal }),
  ).rejects.toMatchObject({ name: "AbortError" });

  const mp4 = new File([new Uint8Array([0, 0, 0, 24, 102, 116, 121, 112])], "clip.mp4", {
    type: "video/mp4",
  });
  const preparedVideo = await prepareAttachmentFile(mp4);
  expect(preparedVideo.blockType).toBe("video");
  expect(preparedVideo.file).toBe(mp4);

  const m4a = new File([new Uint8Array([0, 0, 0, 24])], "voice.m4a", { type: "audio/mp4" });
  const preparedAudio = await prepareAttachmentFile(m4a);
  expect(preparedAudio.blockType).toBe("audio");
  expect(preparedAudio.file).toBe(m4a);
});

it("passes through small GIFs and handles Image-element fallback, HEIC conversion notices, pixel limits, and canvas failure", async () => {
  const gifBytes = new Uint8Array(64);
  gifBytes.set(new TextEncoder().encode("GIF89a"), 0);
  const smallGif = new File([gifBytes], "tiny.gif", { type: "image/gif" });
  const preparedGif = await prepareAttachmentFile(smallGif);
  expect(preparedGif.file).toBe(smallGif);
  expect(preparedGif.converted).toBe(false);

  // createImageBitmap abort after resolution closes bitmap and throws AbortError
  const closeSpy = vi.fn();
  const abortAfterBitmap = new AbortController();
  const bitmapStub = vi.spyOn(globalThis, "createImageBitmap").mockImplementationOnce(async () => {
    abortAfterBitmap.abort();
    const fakeBitmap = { width: 100, height: 100, close: closeSpy };
    return fakeBitmap;
  });
  const heicBytes = new TextEncoder().encode("\x00\x00\x00\x18ftypheic\x00\x00\x00\x00payload");
  const heicFile = new File([heicBytes], "photo.heic", { type: "image/heic" });
  await expect(
    prepareAttachmentFile(heicFile, { signal: abortAfterBitmap.signal }),
  ).rejects.toMatchObject({ name: "AbortError" });
  expect(closeSpy).toHaveBeenCalledTimes(1);

  // Pixel limit exceeded throws clear error
  bitmapStub.mockResolvedValueOnce({
    width: 10_000,
    height: 10_000,
    close: vi.fn(),
  });
  await expect(prepareAttachmentFile(heicFile)).rejects.toThrow("最大5,000万画素");

  // HEIC conversion success (non-resized and resized notices) via real small bitmap
  const realSmallPng = await createCanvasPngFile(32, 32, "real.png");
  const realBitmap = await createImageBitmap(realSmallPng);
  bitmapStub.mockResolvedValueOnce(realBitmap);
  const convertedHeic = await prepareAttachmentFile(heicFile);
  expect(convertedHeic.converted).toBe(true);
  expect(convertedHeic.resized).toBe(false);
  expect(convertedHeic.file.name).toBe("photo.jpg");
  expect(convertedHeic.notice).toContain("HEIC画像を端末内でJPEG変換しました");

  // Canvas 2D unavailable -> compression fails
  const realBitmap2 = await createImageBitmap(realSmallPng);
  bitmapStub.mockResolvedValueOnce(realBitmap2);
  const ctxSpy = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
  await expect(prepareAttachmentFile(heicFile)).rejects.toThrow("5MB以下に圧縮できませんでした");
  ctxSpy.mockRestore();

  // Fallback to Image element when createImageBitmap rejects (success path via valid PNG)
  const oversizedPngBytes = new Uint8Array(MAX_ATTACHMENT_BYTES + 100);
  const realPngBuf = new Uint8Array(await realSmallPng.arrayBuffer());
  oversizedPngBytes.set(realPngBuf, 0);
  const paddedPng = new File([oversizedPngBytes], "padded.png", { type: "image/png" });
  bitmapStub.mockRejectedValueOnce(new Error("bitmap unsupported"));
  const convertedPng = await prepareAttachmentFile(paddedPng);
  expect(convertedPng.converted).toBe(true);
  expect(convertedPng.file.name).toBe("padded.png");
  expect(convertedPng.file.type).toBe("image/png");

  // Non-HEIC decode failure throws generic browser image error
  bitmapStub.mockRejectedValueOnce(new Error("bitmap unsupported"));
  const badBmp = new File([new Uint8Array([0x42, 0x4d, 0, 0, 0, 0])], "broken.bmp", {
    type: "image/bmp",
  });
  await expect(prepareAttachmentFile(badBmp)).rejects.toThrow(
    "この画像形式はこのブラウザで読み込めませんでした",
  );

  bitmapStub.mockRestore();
});

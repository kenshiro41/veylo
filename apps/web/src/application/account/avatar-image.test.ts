import { afterEach, assert, expect, it, vi } from "vite-plus/test";
import type { AvatarCrop } from "@/application/account/avatar-crop";
import {
  prepareAvatarCropSource,
  processAvatarFile,
} from "@/application/account/avatar-image.client";
import { MAX_AVATAR_INPUT_BYTES } from "@veylo/shared";

type ProcessedAvatar = Awaited<ReturnType<typeof processAvatarFile>>;
type Pixel = { r: number; g: number; b: number };
type Channel = keyof Pixel;
type ChannelOrder = readonly [Channel, Channel, Channel];
type SamplePoint = readonly [x: number, y: number];

const CENTER: SamplePoint = [128, 128];
const CORNERS: SamplePoint[] = [
  [32, 32],
  [224, 32],
  [32, 224],
  [224, 224],
];
const GREEN: ChannelOrder = ["g", "r", "b"];
const RED: ChannelOrder = ["r", "g", "b"];
const BLUE: ChannelOrder = ["b", "r", "g"];

async function makeStripedPngFile(): Promise<File> {
  const canvas = document.createElement("canvas");
  canvas.width = 200;
  canvas.height = 100;
  const context = canvas.getContext("2d");
  assert(context);
  context.fillStyle = "#ff0000";
  context.fillRect(0, 0, 67, 100);
  context.fillStyle = "#00ff00";
  context.fillRect(67, 0, 66, 100);
  context.fillStyle = "#0000ff";
  context.fillRect(133, 0, 67, 100);
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
  assert(blob);
  return new File([blob], "striped.png", { type: "image/png" });
}

async function readAvatarPixels(
  processed: ProcessedAvatar,
  points: readonly SamplePoint[],
): Promise<Pixel[]> {
  const blob = new Blob([processed.bytes], { type: processed.mimeType });
  const bitmap = await createImageBitmap(blob);
  try {
    const canvas = document.createElement("canvas");
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    const context = canvas.getContext("2d");
    assert(context);
    context.drawImage(bitmap, 0, 0);
    return points.map(([x, y]) => {
      const data = context.getImageData(x, y, 1, 1).data;
      return { r: data[0], g: data[1], b: data[2] };
    });
  } finally {
    bitmap.close();
  }
}

afterEach(() => {
  vi.restoreAllMocks();
});

it.for([
  {
    name: "default center crop",
    crop: undefined as AvatarCrop | undefined,
    points: [CENTER],
    channels: GREEN,
  },
  {
    name: "pan to the left color region",
    crop: { zoom: 1, offsetX: 0.5, offsetY: 0 },
    points: [CENTER],
    channels: RED,
  },
  {
    name: "pan to the right color region",
    crop: { zoom: 1, offsetX: -0.5, offsetY: 0 },
    points: [CENTER],
    channels: BLUE,
  },
  {
    name: "zoomed center region",
    crop: { zoom: 2, offsetX: 0, offsetY: 0 },
    points: [...CORNERS, CENTER],
    channels: GREEN,
  },
  {
    name: "zoomed left edge region",
    crop: { zoom: 2, offsetX: 1.5, offsetY: 0 },
    points: [...CORNERS, CENTER],
    channels: RED,
  },
])("processes an avatar using $name", async ({ crop, points, channels }) => {
  const processed = await processAvatarFile(await makeStripedPngFile(), crop);
  const pixels = await readAvatarPixels(processed, points);
  const [dominant, quietA, quietB] = channels;
  for (const pixel of pixels) {
    expect(pixel[dominant]).toBeGreaterThan(pixel[quietA] + 40);
    expect(pixel[dominant]).toBeGreaterThan(pixel[quietB] + 40);
  }
});

it("prepares a crop source with decoded dimensions and a revocable preview URL", async () => {
  const file = await makeStripedPngFile();
  const source = await prepareAvatarCropSource(file);
  expect(source.file).toBe(file);
  expect(source.width).toBe(200);
  expect(source.height).toBe(100);
  expect(source.previewUrl).toMatch(/^blob:/);
  const response = await fetch(source.previewUrl);
  expect(response.ok).toBe(true);
  const previewBlob = await response.blob();
  expect(previewBlob.type).toBe("image/png");
  const revoke = vi.spyOn(URL, "revokeObjectURL");
  URL.revokeObjectURL(source.previewUrl);
  expect(revoke).toHaveBeenCalledWith(source.previewUrl);
});

it.for([
  {
    name: "empty",
    file: () => new File([], "empty.png"),
    message: "空のファイル",
  },
  {
    name: "invalid magic bytes",
    file: () => new File(["not an image"], "fake.png", { type: "image/png" }),
    message: "PNG・JPEG・WebP・GIF",
  },
  {
    name: "invalid MIME",
    file: () =>
      new File(['<svg xmlns="http://www.w3.org/2000/svg"></svg>'], "evil.svg", {
        type: "image/svg+xml",
      }),
    message: "PNG・JPEG・WebP・GIF",
  },
  {
    name: "oversized",
    file: () =>
      new File([new Uint8Array(MAX_AVATAR_INPUT_BYTES + 1)], "huge.png", { type: "image/png" }),
    message: "5MB以内",
  },
  {
    name: "corrupt PNG",
    file: () =>
      new File([new Uint8Array([137, 80, 78, 71, 0, 0, 0, 0])], "broken.png", {
        type: "image/png",
      }),
    message: "decoded",
  },
])("rejects $name sources before opening the cropper", async ({ file, message }) => {
  await expect(prepareAvatarCropSource(file())).rejects.toThrow(message);
});

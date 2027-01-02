import { describe, expect, it } from "vite-plus/test";
import {
  type AvatarCrop,
  clampAvatarCrop,
  computeAvatarSourceRect,
  DEFAULT_AVATAR_CROP,
  getAvatarCropBounds,
  getAvatarCropImageStyle,
  isDefaultAvatarCrop,
  MAX_AVATAR_ZOOM,
  MIN_AVATAR_ZOOM,
  panAvatarCrop,
  zoomAvatarCrop,
} from "@/application/account/avatar-crop";

describe("getAvatarCropBounds", () => {
  it.for([
    {
      name: "square at default zoom",
      size: { width: 100, height: 100 },
      zoom: 1,
      expected: { scaleX: 1, scaleY: 1, maxOffsetX: 0, maxOffsetY: 0 },
    },
    {
      name: "landscape at default zoom",
      size: { width: 200, height: 100 },
      zoom: 1,
      expected: { scaleX: 2, scaleY: 1, maxOffsetX: 0.5, maxOffsetY: 0 },
    },
    {
      name: "portrait at default zoom",
      size: { width: 100, height: 200 },
      zoom: 1,
      expected: { scaleX: 1, scaleY: 2, maxOffsetX: 0, maxOffsetY: 0.5 },
    },
    {
      name: "square at zoom two",
      size: { width: 100, height: 100 },
      zoom: 2,
      expected: { scaleX: 2, scaleY: 2, maxOffsetX: 0.5, maxOffsetY: 0.5 },
    },
    {
      name: "landscape at maximum zoom",
      size: { width: 200, height: 100 },
      zoom: MAX_AVATAR_ZOOM,
      expected: { scaleX: 8, scaleY: 4, maxOffsetX: 3.5, maxOffsetY: 1.5 },
    },
    {
      name: "zooms below minimum are clamped",
      size: { width: 200, height: 100 },
      zoom: MIN_AVATAR_ZOOM - 1,
      expected: { scaleX: 2, scaleY: 1, maxOffsetX: 0.5, maxOffsetY: 0 },
    },
    {
      name: "NaN zoom falls back to minimum",
      size: { width: 200, height: 100 },
      zoom: Number.NaN,
      expected: { scaleX: 2, scaleY: 1, maxOffsetX: 0.5, maxOffsetY: 0 },
    },
    {
      name: "zero width falls back",
      size: { width: 0, height: 100 },
      zoom: 2,
      expected: { scaleX: 1, scaleY: 1, maxOffsetX: 0, maxOffsetY: 0 },
    },
    {
      name: "negative width falls back",
      size: { width: -100, height: 100 },
      zoom: 2,
      expected: { scaleX: 1, scaleY: 1, maxOffsetX: 0, maxOffsetY: 0 },
    },
    {
      name: "infinite width falls back",
      size: { width: Number.POSITIVE_INFINITY, height: 100 },
      zoom: 2,
      expected: { scaleX: 1, scaleY: 1, maxOffsetX: 0, maxOffsetY: 0 },
    },
  ])("$name", ({ size, zoom, expected }) => {
    expect(getAvatarCropBounds(size, zoom)).toStrictEqual(expected);
  });
});

describe("clampAvatarCrop", () => {
  const landscape = { width: 200, height: 100 };
  const square = { width: 100, height: 100 };

  it.for([
    {
      name: "clamps offsets to the landscape pan limits",
      size: landscape,
      crop: { zoom: 1, offsetX: 2, offsetY: -3 },
      expected: { zoom: 1, offsetX: 0.5, offsetY: 0 },
    },
    {
      name: "clamps negative offsets and zoom",
      size: landscape,
      crop: { zoom: 0.1, offsetX: -2, offsetY: 1 },
      expected: { zoom: MIN_AVATAR_ZOOM, offsetX: -0.5, offsetY: 0 },
    },
    {
      name: "clamps large zoom and recomputes limits",
      size: square,
      crop: { zoom: 10, offsetX: 5, offsetY: -5 },
      expected: { zoom: MAX_AVATAR_ZOOM, offsetX: 1.5, offsetY: -1.5 },
    },
    {
      name: "normalizes NaN zoom and offsets",
      size: square,
      crop: { zoom: Number.NaN, offsetX: Number.NaN, offsetY: Number.POSITIVE_INFINITY },
      expected: { zoom: MIN_AVATAR_ZOOM, offsetX: 0, offsetY: 0 },
    },
    {
      name: "normalizes negative zero",
      size: square,
      crop: { zoom: 1, offsetX: -0, offsetY: -0 },
      expected: { zoom: 1, offsetX: 0, offsetY: 0 },
    },
    {
      name: "clamps offsets to zero for invalid dimensions",
      size: { width: 0, height: 100 },
      crop: { zoom: 2, offsetX: 0.5, offsetY: -0.5 },
      expected: { zoom: 2, offsetX: 0, offsetY: 0 },
    },
  ])("$name", ({ size, crop, expected }) => {
    const result = clampAvatarCrop(size, crop);
    expect(result).toStrictEqual(expected);
    expect(Object.is(result.offsetX, -0)).toBe(false);
    expect(Object.is(result.offsetY, -0)).toBe(false);
  });
});

describe("panAvatarCrop", () => {
  const landscape = { width: 200, height: 100 };

  it.for([
    {
      name: "adds normalized pan within the horizontal bounds",
      crop: DEFAULT_AVATAR_CROP,
      delta: { x: 0.25, y: 0.2 },
      expected: { zoom: 1, offsetX: 0.25, offsetY: 0 },
    },
    {
      name: "clamps pan at the right edge",
      crop: DEFAULT_AVATAR_CROP,
      delta: { x: 1, y: 0 },
      expected: { zoom: 1, offsetX: 0.5, offsetY: 0 },
    },
    {
      name: "clamps pan from a shifted crop back to the left edge",
      crop: { zoom: 1, offsetX: -0.4, offsetY: 0 },
      delta: { x: -1, y: 0 },
      expected: { zoom: 1, offsetX: -0.5, offsetY: 0 },
    },
    {
      name: "preserves zoom and applies vertical bounds at higher zoom",
      crop: { zoom: 2, offsetX: 0, offsetY: 0 },
      delta: { x: 0.2, y: -0.4 },
      expected: { zoom: 2, offsetX: 0.2, offsetY: -0.4 },
    },
    {
      name: "ignores non-finite delta components",
      crop: { zoom: 1, offsetX: 0.25, offsetY: 0 },
      delta: { x: Number.NaN, y: Number.POSITIVE_INFINITY },
      expected: { zoom: 1, offsetX: 0.25, offsetY: 0 },
    },
  ])("$name", ({ crop, delta, expected }) => {
    expect(panAvatarCrop(landscape, crop, delta)).toStrictEqual(expected);
  });
});

describe("zoomAvatarCrop", () => {
  const landscape = { width: 200, height: 100 };

  it.for([
    {
      name: "preserves the focal point proportionally when zooming in",
      crop: { zoom: 1, offsetX: 0.5, offsetY: 0 },
      nextZoom: 2,
      expected: { zoom: 2, offsetX: 1, offsetY: 0 },
    },
    {
      name: "restores the original pan when zooming back out",
      crop: { zoom: 2, offsetX: 1, offsetY: 0 },
      nextZoom: 1,
      expected: { zoom: 1, offsetX: 0.5, offsetY: 0 },
    },
    {
      name: "keeps a centered crop centered",
      crop: { zoom: 1, offsetX: 0, offsetY: 0 },
      nextZoom: 3,
      expected: { zoom: 3, offsetX: 0, offsetY: 0 },
    },
    {
      name: "clamps zoom above the maximum and scales offsets by the zoom ratio",
      crop: { zoom: 1, offsetX: 0.5, offsetY: 0 },
      nextZoom: 10,
      expected: { zoom: MAX_AVATAR_ZOOM, offsetX: 2, offsetY: 0 },
    },
    {
      name: "clamps zoom below the minimum and collapses offsets",
      crop: { zoom: 4, offsetX: 3.5, offsetY: 0 },
      nextZoom: 0,
      expected: { zoom: MIN_AVATAR_ZOOM, offsetX: 0.5, offsetY: 0 },
    },
    {
      name: "normalizes NaN zoom to the minimum",
      crop: { zoom: 2, offsetX: 1, offsetY: 0 },
      nextZoom: Number.NaN,
      expected: { zoom: MIN_AVATAR_ZOOM, offsetX: 0.5, offsetY: 0 },
    },
    {
      name: "preserves vertical focal point at zoom",
      crop: { zoom: 2, offsetX: 0, offsetY: 0.5 },
      nextZoom: 3,
      expected: { zoom: 3, offsetX: 0, offsetY: 0.75 },
    },
  ])("$name", ({ crop, nextZoom, expected }) => {
    expect(zoomAvatarCrop(landscape, crop, nextZoom)).toStrictEqual(expected);
  });
});

describe("computeAvatarSourceRect", () => {
  const landscape = { width: 200, height: 100 };
  const portrait = { width: 100, height: 200 };
  const square = { width: 100, height: 100 };

  it.for([
    {
      name: "uses the full square image by default",
      size: square,
      crop: undefined,
      expected: { sx: 0, sy: 0, sw: 100, sh: 100 },
    },
    {
      name: "center-crops a landscape image by default",
      size: landscape,
      crop: undefined,
      expected: { sx: 50, sy: 0, sw: 100, sh: 100 },
    },
    {
      name: "center-crops a portrait image by default",
      size: portrait,
      crop: undefined,
      expected: { sx: 0, sy: 50, sw: 100, sh: 100 },
    },
    {
      name: "crops the left edge of a landscape image",
      size: landscape,
      crop: { zoom: 1, offsetX: 0.5, offsetY: 0 },
      expected: { sx: 0, sy: 0, sw: 100, sh: 100 },
    },
    {
      name: "crops the right edge of a landscape image",
      size: landscape,
      crop: { zoom: 1, offsetX: -0.5, offsetY: 0 },
      expected: { sx: 100, sy: 0, sw: 100, sh: 100 },
    },
    {
      name: "crops the top edge of a portrait image",
      size: portrait,
      crop: { zoom: 1, offsetX: 0, offsetY: 0.5 },
      expected: { sx: 0, sy: 0, sw: 100, sh: 100 },
    },
    {
      name: "crops the bottom edge of a portrait image",
      size: portrait,
      crop: { zoom: 1, offsetX: 0, offsetY: -0.5 },
      expected: { sx: 0, sy: 100, sw: 100, sh: 100 },
    },
    {
      name: "zooms around the center of a landscape image",
      size: landscape,
      crop: { zoom: 2, offsetX: 0, offsetY: 0 },
      expected: { sx: 75, sy: 25, sw: 50, sh: 50 },
    },
    {
      name: "clamps a zoomed landscape crop to the left and top edges",
      size: landscape,
      crop: { zoom: 2, offsetX: 1.5, offsetY: 0.5 },
      expected: { sx: 0, sy: 0, sw: 50, sh: 50 },
    },
    {
      name: "clamps a zoomed landscape crop to the right and bottom edges",
      size: landscape,
      crop: { zoom: 2, offsetX: -1.5, offsetY: -0.5 },
      expected: { sx: 150, sy: 50, sw: 50, sh: 50 },
    },
    {
      name: "normalizes invalid crop values",
      size: landscape,
      crop: {
        zoom: Number.NaN,
        offsetX: Number.NaN,
        offsetY: Number.POSITIVE_INFINITY,
      },
      expected: { sx: 50, sy: 0, sw: 100, sh: 100 },
    },
    {
      name: "clamps out-of-range zoom and offsets",
      size: square,
      crop: { zoom: 99, offsetX: 99, offsetY: -99 },
      expected: { sx: 0, sy: 75, sw: 25, sh: 25 },
    },
    {
      name: "returns an empty rect for invalid dimensions",
      size: { width: 0, height: 100 },
      crop: DEFAULT_AVATAR_CROP,
      expected: { sx: 0, sy: 0, sw: 0, sh: 0 },
    },
  ])("$name", ({ size, crop, expected }) => {
    expect(computeAvatarSourceRect(size, crop)).toStrictEqual(expected);
  });
});

describe("getAvatarCropImageStyle", () => {
  const landscape = { width: 200, height: 100 };

  it.for([
    {
      name: "fills a square image at default zoom",
      size: { width: 100, height: 100 },
      crop: DEFAULT_AVATAR_CROP,
      expected: { width: "100%", height: "100%", left: "0%", top: "0%" },
    },
    {
      name: "covers a landscape image at default zoom",
      size: landscape,
      crop: DEFAULT_AVATAR_CROP,
      expected: { width: "200%", height: "100%", left: "-50%", top: "0%" },
    },
    {
      name: "covers a portrait image at default zoom",
      size: { width: 100, height: 200 },
      crop: DEFAULT_AVATAR_CROP,
      expected: { width: "100%", height: "200%", left: "0%", top: "-50%" },
    },
    {
      name: "positions a zoomed image at the top-left edge",
      size: landscape,
      crop: { zoom: 2, offsetX: 1.5, offsetY: 0.5 },
      expected: { width: "400%", height: "200%", left: "0%", top: "0%" },
    },
    {
      name: "positions a zoomed image at the bottom-right edge",
      size: landscape,
      crop: { zoom: 2, offsetX: -1.5, offsetY: -0.5 },
      expected: { width: "400%", height: "200%", left: "-300%", top: "-100%" },
    },
    {
      name: "normalizes invalid crop values",
      size: { width: 100, height: 100 },
      crop: {
        zoom: Number.NaN,
        offsetX: Number.NaN,
        offsetY: Number.NaN,
      },
      expected: { width: "100%", height: "100%", left: "0%", top: "0%" },
    },
    {
      name: "falls back for invalid dimensions",
      size: { width: 0, height: 100 },
      crop: { zoom: 2, offsetX: 0.5, offsetY: 0 },
      expected: { width: "100%", height: "100%", left: "0%", top: "0%" },
    },
  ])("$name", ({ size, crop, expected }) => {
    expect(getAvatarCropImageStyle(size, crop)).toStrictEqual(expected);
  });
});

describe("isDefaultAvatarCrop", () => {
  it.for([
    { name: "default crop", crop: DEFAULT_AVATAR_CROP, expected: true },
    {
      name: "offsets within epsilon",
      crop: { zoom: 1 + 1e-9, offsetX: 1e-9, offsetY: -1e-9 },
      expected: true,
    },
    { name: "zoomed crop", crop: { zoom: 1.05, offsetX: 0, offsetY: 0 }, expected: false },
    { name: "horizontal pan", crop: { zoom: 1, offsetX: 0.05, offsetY: 0 }, expected: false },
    { name: "vertical pan", crop: { zoom: 1, offsetX: 0, offsetY: -0.05 }, expected: false },
    { name: "NaN zoom", crop: { zoom: Number.NaN, offsetX: 0, offsetY: 0 }, expected: false },
  ])("$name", ({ crop, expected }: { crop: AvatarCrop; expected: boolean }) => {
    expect(isDefaultAvatarCrop(crop)).toBe(expected);
  });
});

export const MIN_AVATAR_ZOOM = 1;
export const MAX_AVATAR_ZOOM = 4;
export const AVATAR_ZOOM_STEP = 0.05;

const DEFAULT_EPSILON = 1e-6;

export type AvatarImageSize = { width: number; height: number };
export type AvatarCrop = { zoom: number; offsetX: number; offsetY: number };
export type AvatarSourceRect = { sx: number; sy: number; sw: number; sh: number };

export const DEFAULT_AVATAR_CROP: AvatarCrop = { zoom: 1, offsetX: 0, offsetY: 0 };

function isValidDimension(value: number): boolean {
  return Number.isFinite(value) && value > 0;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

function normalizeZero(value: number): number {
  return value === 0 ? 0 : value;
}

function normalizeZoom(zoom: number): number {
  if (!Number.isFinite(zoom)) return MIN_AVATAR_ZOOM;
  return normalizeZero(clamp(zoom, MIN_AVATAR_ZOOM, MAX_AVATAR_ZOOM));
}

function normalizeOffset(offset: number): number {
  return Number.isFinite(offset) ? offset : 0;
}

export function getAvatarCropBounds(
  size: AvatarImageSize,
  zoom: number,
): { scaleX: number; scaleY: number; maxOffsetX: number; maxOffsetY: number } {
  if (!isValidDimension(size.width) || !isValidDimension(size.height)) {
    return { scaleX: 1, scaleY: 1, maxOffsetX: 0, maxOffsetY: 0 };
  }
  const minSide = Math.min(size.width, size.height);
  const clampedZoom = normalizeZoom(zoom);
  const scaleX = (size.width / minSide) * clampedZoom;
  const scaleY = (size.height / minSide) * clampedZoom;
  return {
    scaleX,
    scaleY,
    maxOffsetX: Math.max(0, (scaleX - 1) / 2),
    maxOffsetY: Math.max(0, (scaleY - 1) / 2),
  };
}

export function clampAvatarCrop(size: AvatarImageSize, crop: AvatarCrop): AvatarCrop {
  const bounds = getAvatarCropBounds(size, crop.zoom);
  return {
    zoom: normalizeZoom(crop.zoom),
    offsetX: normalizeZero(
      clamp(normalizeOffset(crop.offsetX), -bounds.maxOffsetX, bounds.maxOffsetX),
    ),
    offsetY: normalizeZero(
      clamp(normalizeOffset(crop.offsetY), -bounds.maxOffsetY, bounds.maxOffsetY),
    ),
  };
}

export function panAvatarCrop(
  size: AvatarImageSize,
  crop: AvatarCrop,
  delta: { x: number; y: number },
): AvatarCrop {
  return clampAvatarCrop(size, {
    zoom: crop.zoom,
    offsetX: normalizeOffset(crop.offsetX) + normalizeOffset(delta.x),
    offsetY: normalizeOffset(crop.offsetY) + normalizeOffset(delta.y),
  });
}

export function zoomAvatarCrop(
  size: AvatarImageSize,
  crop: AvatarCrop,
  nextZoom: number,
): AvatarCrop {
  const clamped = clampAvatarCrop(size, crop);
  const zoom = normalizeZoom(nextZoom);
  const ratio = zoom / clamped.zoom;
  return clampAvatarCrop(size, {
    zoom,
    offsetX: clamped.offsetX * ratio,
    offsetY: clamped.offsetY * ratio,
  });
}

export function computeAvatarSourceRect(
  size: AvatarImageSize,
  crop: AvatarCrop = DEFAULT_AVATAR_CROP,
): AvatarSourceRect {
  if (!isValidDimension(size.width) || !isValidDimension(size.height)) {
    return { sx: 0, sy: 0, sw: 0, sh: 0 };
  }
  const clamped = clampAvatarCrop(size, crop);
  const minSide = Math.min(size.width, size.height);
  const side = minSide / clamped.zoom;
  const sx = clamp(
    (size.width - side) / 2 - clamped.offsetX * side,
    0,
    Math.max(0, size.width - side),
  );
  const sy = clamp(
    (size.height - side) / 2 - clamped.offsetY * side,
    0,
    Math.max(0, size.height - side),
  );
  return { sx, sy, sw: side, sh: side };
}

export function getAvatarCropImageStyle(
  size: AvatarImageSize,
  crop: AvatarCrop,
): { width: string; height: string; left: string; top: string } {
  const clamped = clampAvatarCrop(size, crop);
  const { scaleX, scaleY } = getAvatarCropBounds(size, clamped.zoom);
  return {
    width: `${scaleX * 100}%`,
    height: `${scaleY * 100}%`,
    left: `${(0.5 - scaleX / 2 + clamped.offsetX) * 100}%`,
    top: `${(0.5 - scaleY / 2 + clamped.offsetY) * 100}%`,
  };
}

export function isDefaultAvatarCrop(crop: AvatarCrop): boolean {
  return (
    Number.isFinite(crop.zoom) &&
    Math.abs(crop.zoom - MIN_AVATAR_ZOOM) <= DEFAULT_EPSILON &&
    Math.abs(crop.offsetX) <= DEFAULT_EPSILON &&
    Math.abs(crop.offsetY) <= DEFAULT_EPSILON
  );
}

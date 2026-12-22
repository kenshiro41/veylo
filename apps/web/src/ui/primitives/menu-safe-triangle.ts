export type Point = readonly [number, number];

export type Rect = {
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
  readonly left: number;
};

const EPSILON = 1e-6;

type SeparationAxis =
  | { readonly axis: "x"; readonly sign: 1 | -1; readonly edge: number }
  | { readonly axis: "y"; readonly sign: 1 | -1; readonly edge: number };

function cross(origin: Point, a: Point, b: Point): number {
  return (a[0] - origin[0]) * (b[1] - origin[1]) - (a[1] - origin[1]) * (b[0] - origin[0]);
}

function comparePoints(a: Point, b: Point): number {
  return a[0] === b[0] ? a[1] - b[1] : a[0] - b[0];
}

function appendHullPoint(hull: Point[], point: Point): void {
  while (hull.length >= 2) {
    const prev = hull[hull.length - 2];
    const last = hull[hull.length - 1];
    if (cross(prev, last, point) > 0) break;
    hull.pop();
  }
  hull.push(point);
}

function buildConvexHull(points: readonly Point[]): Point[] {
  const sorted = [...points].toSorted(comparePoints);
  if (sorted.length <= 2) return sorted;

  const lower: Point[] = [];
  for (const point of sorted) appendHullPoint(lower, point);

  const upper: Point[] = [];
  for (let index = sorted.length - 1; index >= 0; index -= 1) {
    appendHullPoint(upper, sorted[index]);
  }

  lower.pop();
  upper.pop();
  return [...lower, ...upper];
}

export function isPointInRect(point: Point, rect: Rect, padding = 0): boolean {
  const [x, y] = point;
  return (
    x >= rect.left - padding &&
    x <= rect.right + padding &&
    y >= rect.top - padding &&
    y <= rect.bottom + padding
  );
}

export function buildSafePolygon(origin: Point, target: Rect, buffer = 2): Point[] {
  const [ox, oy] = origin;
  const corners: Point[] = [
    [ox - buffer, oy - buffer],
    [ox + buffer, oy - buffer],
    [ox + buffer, oy + buffer],
    [ox - buffer, oy + buffer],
    [target.left - buffer, target.top - buffer],
    [target.right + buffer, target.top - buffer],
    [target.right + buffer, target.bottom + buffer],
    [target.left - buffer, target.bottom + buffer],
  ];
  return buildConvexHull(corners);
}

export function isPointInConvexPolygon(point: Point, polygon: readonly Point[]): boolean {
  if (polygon.length < 3) return false;
  for (let index = 0; index < polygon.length; index += 1) {
    const start = polygon[index];
    const end = polygon[(index + 1) % polygon.length];
    if (cross(start, end, point) < -EPSILON) return false;
  }
  return true;
}

function getSeparationAxis(origin: Point, target: Rect): SeparationAxis | null {
  const [x, y] = origin;
  if (x < target.left) return { axis: "x", sign: 1, edge: target.left };
  if (x > target.right) return { axis: "x", sign: -1, edge: target.right };
  if (y < target.top) return { axis: "y", sign: 1, edge: target.top };
  if (y > target.bottom) return { axis: "y", sign: -1, edge: target.bottom };
  return null;
}

function isRetreating(origin: Point, current: Point, target: Rect, buffer: number): boolean {
  const separation = getSeparationAxis(origin, target);
  if (!separation) return false;
  const originCoord = separation.axis === "x" ? origin[0] : origin[1];
  const currentCoord = separation.axis === "x" ? current[0] : current[1];
  return separation.sign === 1
    ? currentCoord < originCoord - buffer
    : currentCoord > originCoord + buffer;
}

function distanceToRange(value: number, min: number, max: number): number {
  if (value < min) return min - value;
  if (value > max) return value - max;
  return 0;
}

export function isInSafeCorridor(origin: Point, current: Point, target: Rect, buffer = 2): boolean {
  if (isPointInRect(current, target, buffer)) return true;
  if (isRetreating(origin, current, target, buffer)) return false;
  return isPointInConvexPolygon(current, buildSafePolygon(origin, target, buffer));
}

export function shouldAdvanceAnchor(origin: Point, current: Point, target: Rect): boolean {
  const separation = getSeparationAxis(origin, target);
  if (!separation) return false;
  if (separation.axis === "x") {
    return (
      distanceToRange(current[0], target.left, target.right) <
      distanceToRange(origin[0], target.left, target.right)
    );
  }
  return (
    distanceToRange(current[1], target.top, target.bottom) <
    distanceToRange(origin[1], target.top, target.bottom)
  );
}

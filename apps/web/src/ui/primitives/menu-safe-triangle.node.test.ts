import { describe, expect, it } from "vite-plus/test";
import {
  buildSafePolygon,
  isInSafeCorridor,
  isPointInConvexPolygon,
  isPointInRect,
  shouldAdvanceAnchor,
  type Rect,
} from "@/ui/primitives/menu-safe-triangle";

const rightSubmenu: Rect = { left: 200, right: 360, top: 80, bottom: 260 };
const leftFlippedSubmenu: Rect = { left: 40, right: 200, top: 80, bottom: 260 };
const belowSubmenu: Rect = { left: 100, right: 260, top: 200, bottom: 320 };

describe("menu-safe-triangle", () => {
  it("handles right-expanding diagonal intent, straight drop, and backward retreat", () => {
    const origin = [150, 100] as const;

    // Diagonal down-right toward lower half of submenu stays inside corridor
    expect(isInSafeCorridor(origin, [175, 160], rightSubmenu)).toBe(true);
    expect(isInSafeCorridor(origin, [195, 240], rightSubmenu)).toBe(true);

    // Moving straight down onto sibling below stays outside corridor
    expect(isInSafeCorridor(origin, [150, 160], rightSubmenu)).toBe(false);
    expect(isInSafeCorridor(origin, [155, 210], rightSubmenu)).toBe(false);

    // Moving clearly backward (leftward) retreats and leaves corridor
    expect(isInSafeCorridor(origin, [120, 110], rightSubmenu)).toBe(false);

    // Micro-jitter within buffer stays inside corridor
    expect(isInSafeCorridor(origin, [149, 101], rightSubmenu, 2)).toBe(true);
    // Point clearly outside buffer exits corridor
    expect(isInSafeCorridor(origin, [146, 101], rightSubmenu, 2)).toBe(false);

    // Inside target rect is always safe
    expect(isInSafeCorridor(origin, [260, 180], rightSubmenu)).toBe(true);
    expect(isPointInRect([200, 80], rightSubmenu)).toBe(true);
  });

  it("handles left viewport-flipped submenus symmetrically", () => {
    const origin = [250, 100] as const;

    // Diagonal down-left toward flipped submenu stays inside corridor
    expect(isInSafeCorridor(origin, [225, 160], leftFlippedSubmenu)).toBe(true);
    expect(isInSafeCorridor(origin, [205, 245], leftFlippedSubmenu)).toBe(true);

    // Straight down or rightward retreat exits corridor
    expect(isInSafeCorridor(origin, [250, 160], leftFlippedSubmenu)).toBe(false);
    expect(isInSafeCorridor(origin, [280, 110], leftFlippedSubmenu)).toBe(false);
  });

  it("handles top/bottom expansion and scrolled/shifted target rects", () => {
    const topOrigin = [120, 140] as const;
    expect(isInSafeCorridor(topOrigin, [180, 175], belowSubmenu)).toBe(true);
    expect(isInSafeCorridor(topOrigin, [120, 110], belowSubmenu)).toBe(false);

    const scrolledUp: Rect = { left: 200, right: 360, top: 20, bottom: 180 };
    const lowerOrigin = [150, 160] as const;
    // Diagonal up-right toward scrolled submenu stays inside corridor
    expect(isInSafeCorridor(lowerOrigin, [180, 80], scrolledUp)).toBe(true);
    // Moving down away from scrolled submenu exits corridor
    expect(isInSafeCorridor(lowerOrigin, [150, 210], scrolledUp)).toBe(false);
  });

  it("builds a convex polygon containing origin and target corners and detects exterior points", () => {
    const origin = [150, 120] as const;
    const polygon = buildSafePolygon(origin, rightSubmenu, 2);
    expect(polygon.length).toBeGreaterThanOrEqual(4);
    expect(isPointInConvexPolygon(origin, polygon)).toBe(true);
    expect(isPointInConvexPolygon([200, 80], polygon)).toBe(true);
    expect(isPointInConvexPolygon([360, 260], polygon)).toBe(true);
    expect(isPointInConvexPolygon([140, 260], polygon)).toBe(false);
  });

  it("advances anchor only when moving closer to target along the primary separation axis", () => {
    expect(shouldAdvanceAnchor([150, 100], [170, 140], rightSubmenu)).toBe(true);
    expect(shouldAdvanceAnchor([150, 100], [150, 140], rightSubmenu)).toBe(false);
    expect(shouldAdvanceAnchor([150, 100], [140, 120], rightSubmenu)).toBe(false);
    expect(shouldAdvanceAnchor([250, 100], [230, 140], leftFlippedSubmenu)).toBe(true);
    expect(shouldAdvanceAnchor([250, 100], [260, 140], leftFlippedSubmenu)).toBe(false);
    expect(shouldAdvanceAnchor([120, 140], [140, 170], belowSubmenu)).toBe(true);
    expect(shouldAdvanceAnchor([220, 140], [230, 150], rightSubmenu)).toBe(false);
  });

  it("handles origin inside target, upward expansion, and zero-area collinear rects", () => {
    const aboveSubmenu: Rect = { left: 100, right: 260, top: 20, bottom: 120 };
    expect(isInSafeCorridor([220, 140], [230, 150], rightSubmenu)).toBe(true);
    expect(isInSafeCorridor([180, 180], [160, 140], aboveSubmenu)).toBe(true);
    expect(isInSafeCorridor([180, 180], [180, 210], aboveSubmenu)).toBe(false);
    expect(shouldAdvanceAnchor([180, 180], [180, 150], aboveSubmenu)).toBe(true);
    expect(shouldAdvanceAnchor([180, 180], [180, 195], aboveSubmenu)).toBe(false);

    const zeroArea: Rect = { left: 200, right: 200, top: 100, bottom: 100 };
    expect(buildSafePolygon([150, 100], zeroArea, 0).length).toBeGreaterThanOrEqual(2);
    expect(
      isPointInConvexPolygon(
        [150, 100],
        [
          [150, 100],
          [200, 100],
        ],
      ),
    ).toBe(false);
    expect(isInSafeCorridor([150, 100], [200, 100], zeroArea, 0)).toBe(true);
    expect(isInSafeCorridor([150, 100], [120, 100], zeroArea, 0)).toBe(false);
  });
});

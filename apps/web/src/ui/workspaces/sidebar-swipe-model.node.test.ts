import { assert, describe, expect, it } from "vite-plus/test";
import {
  SIDEBAR_SWIPE_EDGE_PX,
  SIDEBAR_SWIPE_LOCK_SLOP_PX,
  SIDEBAR_SWIPE_LONG_PRESS_MS,
  createIdleSwipeState,
  finishSidebarSwipe,
  moveSidebarSwipe,
  shouldPreventTouchMove,
  startSidebarSwipe,
} from "@/ui/workspaces/sidebar-swipe-model";

describe("sidebar-swipe-model", () => {
  it("starts tracking open swipes only within the left edge zone", () => {
    expect(
      startSidebarSwipe({
        menuOpen: false,
        pointerId: 1,
        clientX: 0,
        clientY: 200,
        timeStamp: 100,
        drawerWidth: 320,
      }).phase,
    ).toBe("tracking");

    expect(
      startSidebarSwipe({
        menuOpen: false,
        pointerId: 1,
        clientX: SIDEBAR_SWIPE_EDGE_PX,
        clientY: 200,
        timeStamp: 100,
        drawerWidth: 320,
      }).phase,
    ).toBe("tracking");

    expect(
      startSidebarSwipe({
        menuOpen: false,
        pointerId: 1,
        clientX: SIDEBAR_SWIPE_EDGE_PX + 1,
        clientY: 200,
        timeStamp: 100,
        drawerWidth: 320,
      }),
    ).toStrictEqual(createIdleSwipeState());

    expect(
      startSidebarSwipe({
        menuOpen: false,
        pointerId: 1,
        clientX: -1,
        clientY: 200,
        timeStamp: 100,
        drawerWidth: 320,
      }),
    ).toStrictEqual(createIdleSwipeState());

    expect(
      startSidebarSwipe({
        menuOpen: false,
        pointerId: 1,
        clientX: 10,
        clientY: 200,
        timeStamp: 100,
        drawerWidth: 0,
      }),
    ).toStrictEqual(createIdleSwipeState());
  });

  it("opens on a clear rightward swipe and tracks clamped offset and progress", () => {
    let state = startSidebarSwipe({
      menuOpen: false,
      pointerId: 1,
      clientX: 20,
      clientY: 300,
      timeStamp: 100,
      drawerWidth: 320,
    });
    state = moveSidebarSwipe(state, { pointerId: 1, clientX: 25, clientY: 300, timeStamp: 110 });
    expect(state.phase).toBe("tracking");

    state = moveSidebarSwipe(state, {
      pointerId: 1,
      clientX: 20 + SIDEBAR_SWIPE_LOCK_SLOP_PX + 4,
      clientY: 302,
      timeStamp: 120,
    });
    expect(state.phase).toBe("swiping");
    assert(state.phase === "swiping", "Expected swiping state");
    expect(state.offsetX).toBe(SIDEBAR_SWIPE_LOCK_SLOP_PX + 4 - 320);
    expect(state.progress).toBeCloseTo((SIDEBAR_SWIPE_LOCK_SLOP_PX + 4) / 320, 5);

    state = moveSidebarSwipe(state, { pointerId: 1, clientX: 180, clientY: 305, timeStamp: 180 });
    expect(state.phase).toBe("swiping");
    assert(state.phase === "swiping", "Expected swiping state");
    expect(state.offsetX).toBe(160 - 320);
    expect(state.progress).toBeCloseTo(0.5, 5);

    expect(finishSidebarSwipe(state, { pointerId: 1, clientX: 180, timeStamp: 200 })).toBe("open");
  });

  it("retains short flick velocity across brief same-coordinate pointerup, but cancels on pause or reverse flick", () => {
    // Fast flick followed by pointerup 8ms later at the same coordinate
    let flick = startSidebarSwipe({
      menuOpen: false,
      pointerId: 2,
      clientX: 20,
      clientY: 200,
      timeStamp: 0,
      drawerWidth: 320,
    });
    flick = moveSidebarSwipe(flick, { pointerId: 2, clientX: 40, clientY: 200, timeStamp: 20 });
    flick = moveSidebarSwipe(flick, { pointerId: 2, clientX: 60, clientY: 200, timeStamp: 40 });
    expect(finishSidebarSwipe(flick, { pointerId: 2, clientX: 60, timeStamp: 48 })).toBe("open");

    // Fast move followed by a clear stop (> 80ms) before lifting cancels short drag
    expect(finishSidebarSwipe(flick, { pointerId: 2, clientX: 60, timeStamp: 150 })).toBe("cancel");

    // Slow short drag cancels
    let slow = startSidebarSwipe({
      menuOpen: false,
      pointerId: 3,
      clientX: 20,
      clientY: 200,
      timeStamp: 0,
      drawerWidth: 320,
    });
    slow = moveSidebarSwipe(slow, { pointerId: 3, clientX: 40, clientY: 200, timeStamp: 100 });
    slow = moveSidebarSwipe(slow, { pointerId: 3, clientX: 60, clientY: 200, timeStamp: 400 });
    expect(finishSidebarSwipe(slow, { pointerId: 3, clientX: 60, timeStamp: 408 })).toBe("cancel");

    // Long drag followed by reverse flick (including brief delay before pointerup) cancels
    let reversed = startSidebarSwipe({
      menuOpen: false,
      pointerId: 4,
      clientX: 20,
      clientY: 200,
      timeStamp: 0,
      drawerWidth: 320,
    });
    reversed = moveSidebarSwipe(reversed, {
      pointerId: 4,
      clientX: 140,
      clientY: 200,
      timeStamp: 100,
    });
    reversed = moveSidebarSwipe(reversed, {
      pointerId: 4,
      clientX: 100,
      clientY: 200,
      timeStamp: 120,
    });
    expect(finishSidebarSwipe(reversed, { pointerId: 4, clientX: 100, timeStamp: 128 })).toBe(
      "cancel",
    );
  });

  it("prevents touchmove only once direction locks at or above slop within the long-press window", () => {
    expect(shouldPreventTouchMove(createIdleSwipeState(), 30, 200, 10)).toBe(false);

    const tracking = startSidebarSwipe({
      menuOpen: false,
      pointerId: 1,
      clientX: 16,
      clientY: 500,
      timeStamp: 0,
      drawerWidth: 320,
    });
    // Sub-slop horizontal jitter (e.g. 6px before vertical scroll) does NOT prevent UA scroll
    expect(shouldPreventTouchMove(tracking, 22, 501, 20)).toBe(false);
    // Crossing lock slop rightward horizontally prevents UA pan
    expect(shouldPreventTouchMove(tracking, 16 + SIDEBAR_SWIPE_LOCK_SLOP_PX, 501, 20)).toBe(true);
    // Vertical scroll does not prevent UA pan
    expect(shouldPreventTouchMove(tracking, 18, 480, 20)).toBe(false);
    // Leftward drag (e.g. horizontal table scroll) does not prevent UA pan
    expect(shouldPreventTouchMove(tracking, 4, 500, 20)).toBe(false);
    // Long-press followed by move does not prevent UA selection
    expect(
      shouldPreventTouchMove(
        tracking,
        16 + SIDEBAR_SWIPE_LOCK_SLOP_PX + 4,
        500,
        SIDEBAR_SWIPE_LONG_PRESS_MS + 1,
      ),
    ).toBe(false);

    const swiping = moveSidebarSwipe(tracking, {
      pointerId: 1,
      clientX: 40,
      clientY: 500,
      timeStamp: 30,
    });
    expect(shouldPreventTouchMove(swiping, 40, 520, 40)).toBe(true);
  });

  it("rejects vertical scrolls, wrong directions, and long presses before locking", () => {
    const verticalStart = startSidebarSwipe({
      menuOpen: false,
      pointerId: 1,
      clientX: 16,
      clientY: 200,
      timeStamp: 0,
      drawerWidth: 320,
    });
    expect(
      moveSidebarSwipe(verticalStart, { pointerId: 1, clientX: 24, clientY: 220, timeStamp: 30 }),
    ).toStrictEqual(createIdleSwipeState());

    const wrongDirStart = startSidebarSwipe({
      menuOpen: false,
      pointerId: 1,
      clientX: 20,
      clientY: 200,
      timeStamp: 0,
      drawerWidth: 320,
    });
    expect(
      moveSidebarSwipe(wrongDirStart, { pointerId: 1, clientX: 4, clientY: 200, timeStamp: 30 }),
    ).toStrictEqual(createIdleSwipeState());

    const longPressStart = startSidebarSwipe({
      menuOpen: false,
      pointerId: 1,
      clientX: 16,
      clientY: 200,
      timeStamp: 0,
      drawerWidth: 320,
    });
    expect(
      moveSidebarSwipe(longPressStart, {
        pointerId: 1,
        clientX: 40,
        clientY: 200,
        timeStamp: SIDEBAR_SWIPE_LONG_PRESS_MS + 1,
      }),
    ).toStrictEqual(createIdleSwipeState());
  });

  it("closes an open sidebar on leftward swipe from anywhere and ignores mismatched pointers", () => {
    let state = startSidebarSwipe({
      menuOpen: true,
      pointerId: 7,
      clientX: 260,
      clientY: 300,
      timeStamp: 100,
      drawerWidth: 320,
    });
    expect(state.phase).toBe("tracking");

    // Different pointer ID is ignored
    expect(
      moveSidebarSwipe(state, { pointerId: 99, clientX: 100, clientY: 300, timeStamp: 120 }),
    ).toBe(state);
    expect(finishSidebarSwipe(state, { pointerId: 99, clientX: 100, timeStamp: 120 })).toBe("none");

    state = moveSidebarSwipe(state, { pointerId: 7, clientX: 230, clientY: 302, timeStamp: 130 });
    expect(state.phase).toBe("swiping");
    assert(state.phase === "swiping", "Expected swiping state");
    expect(state.offsetX).toBe(-30);
    expect(state.progress).toBeCloseTo(1 - 30 / 320, 5);

    state = moveSidebarSwipe(state, { pointerId: 7, clientX: 150, clientY: 304, timeStamp: 180 });
    expect(finishSidebarSwipe(state, { pointerId: 7, clientX: 150, timeStamp: 188 })).toBe("close");
  });
});

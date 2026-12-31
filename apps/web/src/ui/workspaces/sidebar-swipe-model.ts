export const SIDEBAR_SWIPE_EDGE_PX = 24;
export const SIDEBAR_SWIPE_LOCK_SLOP_PX = 8;
export const SIDEBAR_SWIPE_LONG_PRESS_MS = 350;

const SIDEBAR_SWIPE_HORIZONTAL_RATIO = 1.5;
const SIDEBAR_SWIPE_COMMIT_DISTANCE_PX = 72;
const SIDEBAR_SWIPE_COMMIT_RATIO = 0.25;
const SIDEBAR_SWIPE_FLICK_DISTANCE_PX = 32;
const SIDEBAR_SWIPE_FLICK_VELOCITY_PX_PER_MS = 0.45;
const SIDEBAR_SWIPE_VELOCITY_WINDOW_MS = 80;

type SidebarSwipeMode = "open" | "close";

export type SidebarSwipeState =
  | { phase: "idle" }
  | {
      phase: "tracking";
      mode: SidebarSwipeMode;
      pointerId: number;
      startX: number;
      startY: number;
      startTime: number;
      drawerWidth: number;
    }
  | {
      phase: "swiping";
      mode: SidebarSwipeMode;
      pointerId: number;
      startX: number;
      lastX: number;
      lastTime: number;
      lastMoveTime: number;
      velocityX: number;
      drawerWidth: number;
      offsetX: number;
      progress: number;
    };

type SidebarSwipeStartInput = {
  menuOpen: boolean;
  pointerId: number;
  clientX: number;
  clientY: number;
  timeStamp: number;
  drawerWidth: number;
  edgeLimitPx?: number;
};

type SidebarSwipeMoveInput = {
  pointerId: number;
  clientX: number;
  clientY: number;
  timeStamp: number;
};

type SidebarSwipeEndInput = {
  pointerId: number;
  clientX: number;
  timeStamp: number;
};

type SidebarSwipeOutcome = "open" | "close" | "cancel" | "none";

const IDLE_STATE: SidebarSwipeState = { phase: "idle" };

export function createIdleSwipeState(): SidebarSwipeState {
  return IDLE_STATE;
}

function computeSwipeMetrics(mode: SidebarSwipeMode, dx: number, drawerWidth: number) {
  if (mode === "open") {
    const clamped = Math.min(drawerWidth, Math.max(0, dx));
    return {
      offsetX: clamped - drawerWidth,
      progress: clamped / drawerWidth,
    };
  }
  const clamped = Math.max(-drawerWidth, Math.min(0, dx));
  return {
    offsetX: clamped,
    progress: 1 + clamped / drawerWidth,
  };
}

export function startSidebarSwipe(input: SidebarSwipeStartInput): SidebarSwipeState {
  if (input.drawerWidth <= 0) return IDLE_STATE;
  const edgeLimit = input.edgeLimitPx ?? SIDEBAR_SWIPE_EDGE_PX;
  if (!input.menuOpen && (input.clientX < 0 || input.clientX > edgeLimit)) {
    return IDLE_STATE;
  }
  return {
    phase: "tracking",
    mode: input.menuOpen ? "close" : "open",
    pointerId: input.pointerId,
    startX: input.clientX,
    startY: input.clientY,
    startTime: input.timeStamp,
    drawerWidth: input.drawerWidth,
  };
}

function evaluateTrackingDirection(
  state: Extract<SidebarSwipeState, { phase: "tracking" }>,
  clientX: number,
  clientY: number,
  timeStamp: number,
): "pending" | "lock" | "reject" {
  if (timeStamp - state.startTime > SIDEBAR_SWIPE_LONG_PRESS_MS) return "reject";
  const dx = clientX - state.startX;
  const dy = clientY - state.startY;
  if (Math.hypot(dx, dy) < SIDEBAR_SWIPE_LOCK_SLOP_PX) return "pending";
  if (Math.abs(dx) < Math.abs(dy) * SIDEBAR_SWIPE_HORIZONTAL_RATIO) return "reject";
  const validDirection = state.mode === "open" ? dx > 0 : dx < 0;
  return validDirection ? "lock" : "reject";
}

function lockTrackingSwipe(
  state: Extract<SidebarSwipeState, { phase: "tracking" }>,
  input: SidebarSwipeMoveInput,
): SidebarSwipeState {
  const decision = evaluateTrackingDirection(state, input.clientX, input.clientY, input.timeStamp);
  if (decision === "pending") return state;
  if (decision === "reject") return IDLE_STATE;
  const dx = input.clientX - state.startX;
  const dt = input.timeStamp - state.startTime;
  const metrics = computeSwipeMetrics(state.mode, dx, state.drawerWidth);
  return {
    phase: "swiping",
    mode: state.mode,
    pointerId: state.pointerId,
    startX: state.startX,
    lastX: input.clientX,
    lastTime: input.timeStamp,
    lastMoveTime: input.timeStamp,
    velocityX: dt > 0 ? dx / dt : 0,
    drawerWidth: state.drawerWidth,
    offsetX: metrics.offsetX,
    progress: metrics.progress,
  };
}

function resolveVelocity(
  state: Extract<SidebarSwipeState, { phase: "swiping" }>,
  clientX: number,
  timeStamp: number,
) {
  const delta = clientX - state.lastX;
  const dt = timeStamp - state.lastTime;
  if (delta !== 0 && dt > 0) return delta / dt;
  if (timeStamp - state.lastMoveTime <= SIDEBAR_SWIPE_VELOCITY_WINDOW_MS) return state.velocityX;
  return 0;
}

export function moveSidebarSwipe(
  state: SidebarSwipeState,
  input: SidebarSwipeMoveInput,
): SidebarSwipeState {
  if (state.phase === "idle" || state.pointerId !== input.pointerId) return state;
  if (state.phase === "tracking") return lockTrackingSwipe(state, input);
  const dx = input.clientX - state.startX;
  const moved = input.clientX !== state.lastX;
  const velocityX = resolveVelocity(state, input.clientX, input.timeStamp);
  const metrics = computeSwipeMetrics(state.mode, dx, state.drawerWidth);
  return {
    ...state,
    lastX: input.clientX,
    lastTime: input.timeStamp,
    lastMoveTime: moved ? input.timeStamp : state.lastMoveTime,
    velocityX,
    offsetX: metrics.offsetX,
    progress: metrics.progress,
  };
}

export function shouldPreventTouchMove(
  state: SidebarSwipeState,
  clientX: number,
  clientY: number,
  timeStamp: number,
): boolean {
  if (state.phase === "idle") return false;
  if (state.phase === "swiping") return true;
  return evaluateTrackingDirection(state, clientX, clientY, timeStamp) === "lock";
}

function shouldCommitSwipe(
  directionalDistance: number,
  directionalVelocity: number,
  drawerWidth: number,
) {
  if (directionalVelocity <= -SIDEBAR_SWIPE_FLICK_VELOCITY_PX_PER_MS) return false;
  const distanceThreshold = Math.min(
    SIDEBAR_SWIPE_COMMIT_DISTANCE_PX,
    drawerWidth * SIDEBAR_SWIPE_COMMIT_RATIO,
  );
  if (directionalDistance >= distanceThreshold) return true;
  return (
    directionalDistance >= SIDEBAR_SWIPE_FLICK_DISTANCE_PX &&
    directionalVelocity >= SIDEBAR_SWIPE_FLICK_VELOCITY_PX_PER_MS
  );
}

export function finishSidebarSwipe(
  state: SidebarSwipeState,
  input: SidebarSwipeEndInput,
): SidebarSwipeOutcome {
  if (state.phase === "idle" || state.pointerId !== input.pointerId) return "none";
  if (state.phase === "tracking") return "cancel";
  const dx = input.clientX - state.startX;
  const velocityX = resolveVelocity(state, input.clientX, input.timeStamp);
  const direction = state.mode === "open" ? 1 : -1;
  return shouldCommitSwipe(dx * direction, velocityX * direction, state.drawerWidth)
    ? state.mode
    : "cancel";
}

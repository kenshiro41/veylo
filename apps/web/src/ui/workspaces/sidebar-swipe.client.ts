import { type RefObject, useEffect } from "react";
import {
  SIDEBAR_SWIPE_EDGE_PX,
  type SidebarSwipeState,
  createIdleSwipeState,
  finishSidebarSwipe,
  moveSidebarSwipe,
  shouldPreventTouchMove,
  startSidebarSwipe,
} from "@/ui/workspaces/sidebar-swipe-model";
import styles from "@/ui/workspaces/workspace.module.css";

const REDUCED_MOTION_QUERY = "(prefers-reduced-motion: reduce)";
const PINCH_ZOOM_SCALE_THRESHOLD = 1.05;
const FALLBACK_DRAWER_MAX_WIDTH = 320;
const FALLBACK_DRAWER_GUTTER = 48;
const BLOCKED_TARGET_SELECTOR =
  'input[type="range"], [role="slider"], .bn-formatting-toolbar, [data-testid="compact-editor-dock"], [data-dragging="true"], .bn-side-menu';
const CLOSE_BLOCKED_INPUT_SELECTOR = "input, textarea, select";
const BASE_OVERLAY_SELECTOR =
  '[role="dialog"]:not([hidden]), [role="alertdialog"]:not([hidden]), [role="listbox"]:not([hidden]), [role="menu"]:not([hidden])';
const POPOVER_OVERLAY_SELECTOR = `${BASE_OVERLAY_SELECTOR}, :popover-open`;
const NON_BLOCKING_OVERLAY_ROLES = new Set(["alert", "status", "log", "tooltip"]);

type SidebarSwipeOptions = {
  enabled: boolean;
  menuOpen: boolean;
  overlayBusy: boolean;
  open: () => void;
  close: () => void;
  workspaceRef: RefObject<HTMLDivElement | null>;
  sidebarRef: RefObject<HTMLDivElement | null>;
};

function isVisibleOverlay(el: Element): boolean {
  if (el.closest('[hidden], [aria-hidden="true"], [inert]') !== null) return false;
  if (el.getClientRects().length === 0) return false;
  const style = window.getComputedStyle(el);
  if (
    style.display === "none" ||
    style.visibility === "hidden" ||
    style.visibility === "collapse"
  ) {
    return false;
  }
  if (style.pointerEvents === "none") return false;
  return Number.parseFloat(style.opacity || "1") > 0;
}

function detectPopoverOpenSupport(): boolean {
  if (typeof CSS === "undefined" || typeof CSS.supports !== "function") return false;
  try {
    return CSS.supports("selector(:popover-open)");
  } catch {
    return false;
  }
}

function isElementPopoverOpen(el: Element, supportsPopoverOpen: boolean): boolean {
  return supportsPopoverOpen && el.matches(":popover-open");
}

function isPopupContainer(
  el: Element,
  workspace: HTMLElement,
  supportsPopoverOpen: boolean,
): boolean {
  let current: Element | null = el;
  while (
    current &&
    current !== document.body &&
    current !== workspace &&
    current.getAttribute("data-testid") !== "sidebar"
  ) {
    const style = window.getComputedStyle(current);
    if (
      style.position === "fixed" ||
      style.position === "absolute" ||
      current.hasAttribute("data-dialog") ||
      current.getAttribute("aria-modal") === "true" ||
      isElementPopoverOpen(current, supportsPopoverOpen)
    ) {
      return true;
    }
    current = current.parentElement;
  }
  return false;
}

function hasNonSidebarOverlay(workspace: HTMLElement, supportsPopoverOpen: boolean) {
  const overlays = document.querySelectorAll(
    supportsPopoverOpen ? POPOVER_OVERLAY_SELECTOR : BASE_OVERLAY_SELECTOR,
  );
  return Array.from(overlays).some((el) => {
    const role = el.getAttribute("role");
    if (role && NON_BLOCKING_OVERLAY_ROLES.has(role)) return false;
    if (
      (role === "dialog" || role === "alertdialog") &&
      el.getAttribute("data-testid") === "sidebar"
    ) {
      return false;
    }
    if (role === "listbox" && !isPopupContainer(el, workspace, supportsPopoverOpen)) return false;
    return isVisibleOverlay(el);
  });
}

function hasActiveTextSelection() {
  const selection = window.getSelection();
  if (selection && !selection.isCollapsed) return true;
  const active = document.activeElement;
  if (active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement) {
    return (
      active.selectionStart !== null &&
      active.selectionEnd !== null &&
      active.selectionStart !== active.selectionEnd
    );
  }
  return false;
}

function isZoomedViewport() {
  const scale = window.visualViewport?.scale ?? 1;
  return scale > PINCH_ZOOM_SCALE_THRESHOLD;
}

function canScrollHorizontallyInSwipeDirection(element: Element, menuOpen: boolean) {
  if (element.scrollWidth <= element.clientWidth + 1) return false;
  const isTextInput = element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement;
  if (!isTextInput) {
    const { overflowX } = window.getComputedStyle(element);
    if (overflowX !== "auto" && overflowX !== "scroll") return false;
  }
  if (!menuOpen) return element.scrollLeft > 0;
  return element.scrollLeft + element.clientWidth < element.scrollWidth - 1;
}

function hasConflictingHorizontalScroll(target: Element, menuOpen: boolean, root: HTMLElement) {
  let current: Element | null = target;
  while (current && current !== root) {
    if (canScrollHorizontallyInSwipeDirection(current, menuOpen)) return true;
    current = current.parentElement;
  }
  return false;
}

function isBlockedTarget(target: EventTarget | null, menuOpen: boolean, root: HTMLElement) {
  if (!(target instanceof Element)) return false;
  if (target.closest(BLOCKED_TARGET_SELECTOR)) return true;
  if (menuOpen && target.closest(CLOSE_BLOCKED_INPUT_SELECTOR)) return true;
  return hasConflictingHorizontalScroll(target, menuOpen, root);
}

function measureDrawerWidth(sidebar: HTMLElement | null) {
  const measured = sidebar?.getBoundingClientRect().width ?? 0;
  if (measured > 0) return measured;
  return Math.max(
    0,
    Math.min(FALLBACK_DRAWER_MAX_WIDTH, window.innerWidth - FALLBACK_DRAWER_GUTTER),
  );
}

function applySwipePreview(
  workspace: HTMLElement,
  state: Extract<SidebarSwipeState, { phase: "swiping" }>,
) {
  if (window.matchMedia(REDUCED_MOTION_QUERY).matches) return;
  workspace.classList.toggle(styles.swipingOpen, state.mode === "open");
  workspace.classList.toggle(styles.swipingClose, state.mode === "close");
  workspace.style.setProperty("--sidebar-swipe-x", `${state.offsetX}px`);
  workspace.style.setProperty("--sidebar-swipe-progress", String(state.progress));
}

function clearSwipePreview(workspace: HTMLElement | null) {
  if (!workspace) return;
  workspace.classList.remove(styles.swipingOpen, styles.swipingClose);
  workspace.style.removeProperty("--sidebar-swipe-x");
  workspace.style.removeProperty("--sidebar-swipe-progress");
}

function createClickSuppressor() {
  let timer: number | null = null;
  let active = false;
  const suppressClick = (event: MouseEvent) => {
    event.preventDefault();
    event.stopPropagation();
    disarm();
  };
  const disarm = () => {
    if (timer !== null) {
      window.clearTimeout(timer);
      timer = null;
    }
    if (!active) return;
    active = false;
    window.removeEventListener("click", suppressClick, true);
  };
  const arm = () => {
    disarm();
    active = true;
    window.addEventListener("click", suppressClick, true);
    timer = window.setTimeout(disarm, 0);
  };
  return { arm, disarm };
}

type SwipeControllerContext = {
  workspace: HTMLDivElement;
  sidebarRef: RefObject<HTMLDivElement | null>;
  menuOpen: boolean;
  overlayBusy: boolean;
  open: () => void;
  close: () => void;
};

type SwipeRuntime = {
  state: SidebarSwipeState;
  composing: boolean;
  supportsPopoverOpen: boolean;
  activeTouchPointers: Set<number>;
  clickSuppressor: ReturnType<typeof createClickSuppressor>;
  cancel: () => void;
  resetAll: () => void;
};

function readSafeAreaLeftPx(root: HTMLElement): number {
  const topbar = root.querySelector<HTMLElement>('[data-testid="topbar"]');
  const raw = Number.parseFloat(
    getComputedStyle(root).getPropertyValue("--safe-area-left") ||
      (topbar ? getComputedStyle(topbar).paddingLeft : "0"),
  );
  return Number.isFinite(raw) && raw > 0 ? raw : 0;
}

function canStartSwipe(
  event: PointerEvent,
  ctx: SwipeControllerContext,
  rt: Pick<SwipeRuntime, "composing" | "supportsPopoverOpen">,
  edgeLimit: number,
) {
  if (!event.isPrimary || ctx.overlayBusy || rt.composing) return false;
  if (!ctx.menuOpen && (event.clientX < 0 || event.clientX > edgeLimit)) return false;
  if (!(event.target instanceof Node) || !ctx.workspace.contains(event.target)) return false;
  if (!ctx.menuOpen && isZoomedViewport()) return false;
  if (hasActiveTextSelection()) return false;
  if (isBlockedTarget(event.target, ctx.menuOpen, ctx.workspace)) return false;
  return !hasNonSidebarOverlay(ctx.workspace, rt.supportsPopoverOpen);
}

function createPointerHandlers(ctx: SwipeControllerContext, rt: SwipeRuntime) {
  const onPointerDown = (event: PointerEvent) => {
    if (event.pointerType !== "touch") return;
    rt.activeTouchPointers.add(event.pointerId);
    if (rt.activeTouchPointers.size > 1) {
      rt.cancel();
      return;
    }
    const edgeLimit = SIDEBAR_SWIPE_EDGE_PX + readSafeAreaLeftPx(ctx.workspace);
    if (!canStartSwipe(event, ctx, rt, edgeLimit)) return;
    rt.state = startSidebarSwipe({
      menuOpen: ctx.menuOpen,
      pointerId: event.pointerId,
      clientX: event.clientX,
      clientY: event.clientY,
      timeStamp: event.timeStamp,
      drawerWidth: measureDrawerWidth(ctx.sidebarRef.current),
      edgeLimitPx: edgeLimit,
    });
  };

  const onPointerMove = (event: PointerEvent) => {
    if (event.pointerType !== "touch") return;
    if (rt.state.phase === "idle" || rt.state.pointerId !== event.pointerId) return;
    if (rt.composing || rt.activeTouchPointers.size > 1) {
      rt.cancel();
      return;
    }
    if (rt.state.phase === "tracking" && hasActiveTextSelection()) {
      rt.cancel();
      return;
    }
    const next = moveSidebarSwipe(rt.state, {
      pointerId: event.pointerId,
      clientX: event.clientX,
      clientY: event.clientY,
      timeStamp: event.timeStamp,
    });
    rt.state = next;
    if (next.phase === "swiping") applySwipePreview(ctx.workspace, next);
    else if (next.phase === "idle") clearSwipePreview(ctx.workspace);
  };

  const onPointerUp = (event: PointerEvent) => {
    if (event.pointerType !== "touch") return;
    rt.activeTouchPointers.delete(event.pointerId);
    if (rt.state.phase === "idle" || rt.state.pointerId !== event.pointerId) return;
    const wasSwiping = rt.state.phase === "swiping";
    const outcome = finishSidebarSwipe(rt.state, {
      pointerId: event.pointerId,
      clientX: event.clientX,
      timeStamp: event.timeStamp,
    });
    rt.cancel();
    if (wasSwiping) rt.clickSuppressor.arm();
    if (outcome === "open") ctx.open();
    else if (outcome === "close") ctx.close();
  };

  const onPointerCancel = (event: PointerEvent) => {
    if (event.pointerType !== "touch") return;
    rt.activeTouchPointers.delete(event.pointerId);
    if (rt.state.phase !== "idle" && rt.state.pointerId === event.pointerId) rt.cancel();
  };

  const onTouchMove = (event: TouchEvent) => {
    if (event.touches.length !== 1 || rt.composing || !event.cancelable) return;
    const touch = event.touches[0];
    if (shouldPreventTouchMove(rt.state, touch.clientX, touch.clientY, event.timeStamp)) {
      event.preventDefault();
    }
  };

  return { onPointerDown, onPointerMove, onPointerUp, onPointerCancel, onTouchMove };
}

function attachSidebarSwipeListeners(ctx: SwipeControllerContext) {
  const rt: SwipeRuntime = {
    state: createIdleSwipeState(),
    composing: false,
    supportsPopoverOpen: detectPopoverOpenSupport(),
    activeTouchPointers: new Set<number>(),
    clickSuppressor: createClickSuppressor(),
    cancel: () => {
      rt.state = createIdleSwipeState();
      clearSwipePreview(ctx.workspace);
    },
    resetAll: () => {
      rt.activeTouchPointers.clear();
      rt.cancel();
    },
  };
  const pointer = createPointerHandlers(ctx, rt);
  const onCompositionStart = () => {
    rt.composing = true;
    rt.cancel();
  };
  const onCompositionEnd = () => {
    rt.composing = false;
  };
  const onVisibilityChange = () => {
    if (document.hidden) rt.resetAll();
  };
  const onSelectionChange = () => {
    if (rt.state.phase === "tracking" && hasActiveTextSelection()) rt.cancel();
  };

  window.addEventListener("pointerdown", pointer.onPointerDown);
  window.addEventListener("pointermove", pointer.onPointerMove);
  window.addEventListener("pointerup", pointer.onPointerUp);
  window.addEventListener("pointercancel", pointer.onPointerCancel);
  if (!ctx.menuOpen) {
    ctx.workspace.addEventListener("touchmove", pointer.onTouchMove, { passive: false });
  }
  window.addEventListener("compositionstart", onCompositionStart);
  window.addEventListener("compositionend", onCompositionEnd);
  window.addEventListener("dragstart", rt.cancel);
  window.addEventListener("blur", rt.resetAll);
  window.addEventListener("resize", rt.resetAll);
  window.addEventListener("orientationchange", rt.resetAll);
  document.addEventListener("visibilitychange", onVisibilityChange);
  document.addEventListener("selectionchange", onSelectionChange);
  window.visualViewport?.addEventListener("resize", rt.resetAll);

  return () => {
    window.removeEventListener("pointerdown", pointer.onPointerDown);
    window.removeEventListener("pointermove", pointer.onPointerMove);
    window.removeEventListener("pointerup", pointer.onPointerUp);
    window.removeEventListener("pointercancel", pointer.onPointerCancel);
    if (!ctx.menuOpen) {
      ctx.workspace.removeEventListener("touchmove", pointer.onTouchMove);
    }
    window.removeEventListener("compositionstart", onCompositionStart);
    window.removeEventListener("compositionend", onCompositionEnd);
    window.removeEventListener("dragstart", rt.cancel);
    window.removeEventListener("blur", rt.resetAll);
    window.removeEventListener("resize", rt.resetAll);
    window.removeEventListener("orientationchange", rt.resetAll);
    document.removeEventListener("visibilitychange", onVisibilityChange);
    document.removeEventListener("selectionchange", onSelectionChange);
    window.visualViewport?.removeEventListener("resize", rt.resetAll);
    rt.clickSuppressor.disarm();
    clearSwipePreview(ctx.workspace);
  };
}

export function useSidebarSwipe({
  enabled,
  menuOpen,
  overlayBusy,
  open,
  close,
  workspaceRef,
  sidebarRef,
}: SidebarSwipeOptions) {
  useEffect(() => {
    const workspace = workspaceRef.current;
    if (!enabled || !workspace) {
      clearSwipePreview(workspace);
      return;
    }
    return attachSidebarSwipeListeners({
      workspace,
      sidebarRef,
      menuOpen,
      overlayBusy,
      open,
      close,
    });
  }, [enabled, menuOpen, overlayBusy, open, close, workspaceRef, sidebarRef]);
}

import type { MenuStore } from "@ariakit/react";
import type { RefObject } from "react";
import {
  isInSafeCorridor,
  isPointInRect,
  type Point,
  shouldAdvanceAnchor,
} from "@/ui/primitives/menu-safe-triangle";

const SAFE_CORRIDOR_BUFFER_PX = 2;
const SAFE_TRANSIT_REST_MS = 150;
const TRANSIT_ATTR = "data-submenu-transit";
const SECONDARY_HOVER_EVENTS = ["mouseover", "mouseenter", "mouseout", "mouseleave"] as const;

export type ChildRegistration = {
  elementRef: RefObject<HTMLDivElement | null>;
  isHoldingPointer: (point: Point) => boolean;
};

export type SafeMenuTreeValue = {
  menuElementRef: RefObject<HTMLDivElement | null>;
  parentTree: SafeMenuTreeValue | null;
  registerChild: (child: ChildRegistration) => () => void;
};

export type MenuTriggerPointerValue = {
  lastPointRef: RefObject<Point | null>;
  lastPointerTypeRef: RefObject<string>;
  recordPointer: (event: { clientX: number; clientY: number; pointerType?: string }) => void;
  resetForKeyboard: () => void;
};

export type TransitControllerDeps = {
  store: MenuStore;
  menuRef: RefObject<HTMLDivElement | null>;
  parentTree: SafeMenuTreeValue | null;
  childrenRef: RefObject<ChildRegistration[]>;
  triggerPointer: MenuTriggerPointerValue | null;
};

export type TransitController = {
  evaluateHoverEvent: (event: MouseEvent) => boolean;
  isEventInCorridor: (event: MouseEvent) => boolean;
  shouldStopHoverEvent: (event: MouseEvent) => boolean;
  isHoldingPointer: (point: Point) => boolean;
  clearTransit: () => void;
  resetTransit: () => void;
  setPointerType: (pointerType: string) => void;
  isTransitActive: () => boolean;
  seedFromTrigger: () => void;
};

type TransitRuntime = {
  anchorPoint: Point | null;
  lastPoint: Point | null;
  lastPointerType: string;
  inTransit: boolean;
  restTimer: number | null;
  decisionCache: WeakMap<MouseEvent, boolean>;
};

function isMousePointer(pointerType: string) {
  return pointerType === "mouse";
}

function isEventInsideElement(element: Element | null, target: EventTarget | null, point: Point) {
  if (!element) return false;
  if (target instanceof Node && element.contains(target)) return true;
  return isPointInRect(point, element.getBoundingClientRect());
}

function isInsideAncestorMenu(parentTree: SafeMenuTreeValue | null, node: Node): boolean {
  let current = parentTree;
  while (current) {
    if (current.menuElementRef.current?.contains(node)) return true;
    current = current.parentTree;
  }
  return false;
}

function dispatchSyntheticMouseMove(x: number, y: number, parentTree: SafeMenuTreeValue | null) {
  const target = document.elementFromPoint(x, y);
  if (!(target instanceof Element) || !isInsideAncestorMenu(parentTree, target)) return;
  target.dispatchEvent(
    new MouseEvent("mousemove", {
      bubbles: true,
      cancelable: true,
      composed: true,
      clientX: x,
      clientY: y,
    }),
  );
}

function resolveMenuElement(deps: TransitControllerDeps): HTMLElement | null {
  return deps.menuRef.current ?? deps.store.getState().contentElement;
}

function isFocusInsideMenuTree(
  menuElement: HTMLElement | null,
  children: readonly ChildRegistration[],
): boolean {
  const active = document.activeElement;
  if (!active) return false;
  if (menuElement?.contains(active)) return true;
  return children.some((child) => child.elementRef.current?.contains(active) ?? false);
}

function isInsideTreeOrDisclosure(
  deps: TransitControllerDeps,
  point: Point,
  target: EventTarget | null,
) {
  if (isEventInsideElement(resolveMenuElement(deps), target, point)) return "menu" as const;
  if (deps.childrenRef.current.some((child) => child.isHoldingPointer(point))) {
    return "menu" as const;
  }
  const { disclosureElement, anchorElement } = deps.store.getState();
  const inTrigger =
    isEventInsideElement(disclosureElement, target, point) ||
    isEventInsideElement(anchorElement, target, point);
  return inTrigger ? ("trigger" as const) : ("outside" as const);
}

function updateParentTransitAttr(parentTree: SafeMenuTreeValue | null, active: boolean) {
  const parentEl = parentTree?.menuElementRef.current;
  if (!parentEl) return;
  if (active) parentEl.setAttribute(TRANSIT_ATTR, "true");
  else parentEl.removeAttribute(TRANSIT_ATTR);
}

function clearTransitState(deps: TransitControllerDeps, runtime: TransitRuntime) {
  if (runtime.restTimer !== null) {
    window.clearTimeout(runtime.restTimer);
    runtime.restTimer = null;
  }
  if (!runtime.inTransit) return;
  runtime.inTransit = false;
  updateParentTransitAttr(deps.parentTree, false);
}

function isPointInCorridor(deps: TransitControllerDeps, runtime: TransitRuntime, point: Point) {
  const menuEl = resolveMenuElement(deps);
  if (!menuEl || !runtime.anchorPoint || !isMousePointer(runtime.lastPointerType)) return false;
  return isInSafeCorridor(
    runtime.anchorPoint,
    point,
    menuEl.getBoundingClientRect(),
    SAFE_CORRIDOR_BUFFER_PX,
  );
}

function isParentMenuOrTriggerEvent(deps: TransitControllerDeps, event: MouseEvent): boolean {
  const { disclosureElement, anchorElement } = deps.store.getState();
  const menuEl = resolveMenuElement(deps);
  const candidates =
    event.type === "mouseout" || event.type === "mouseleave"
      ? [event.target, event.relatedTarget]
      : [event.target];
  for (const candidate of candidates) {
    if (!(candidate instanceof Node)) continue;
    if (menuEl?.contains(candidate)) continue;
    if (deps.childrenRef.current.some((child) => child.elementRef.current?.contains(candidate))) {
      continue;
    }
    if (
      disclosureElement?.contains(candidate) ||
      anchorElement?.contains(candidate) ||
      isInsideAncestorMenu(deps.parentTree, candidate)
    ) {
      return true;
    }
  }
  return false;
}

function scheduleRestHide(deps: TransitControllerDeps, runtime: TransitRuntime) {
  if (runtime.restTimer !== null) window.clearTimeout(runtime.restTimer);
  runtime.restTimer = window.setTimeout(() => {
    runtime.restTimer = null;
    const point = runtime.lastPoint;
    clearTransitState(deps, runtime);
    runtime.anchorPoint = null;
    if (!point || !deps.store.getState().open) return;
    if (!isMousePointer(runtime.lastPointerType) || document.hidden) return;
    if (isInsideTreeOrDisclosure(deps, point, null) !== "outside") return;
    if (isFocusInsideMenuTree(resolveMenuElement(deps), deps.childrenRef.current)) return;
    deps.store.hide();
    dispatchSyntheticMouseMove(point[0], point[1], deps.parentTree);
  }, SAFE_TRANSIT_REST_MS);
}

function enterCorridor(deps: TransitControllerDeps, runtime: TransitRuntime, point: Point) {
  const rect = resolveMenuElement(deps)?.getBoundingClientRect();
  if (rect && runtime.anchorPoint && shouldAdvanceAnchor(runtime.anchorPoint, point, rect)) {
    runtime.anchorPoint = point;
  }
  runtime.inTransit = true;
  updateParentTransitAttr(deps.parentTree, true);
  scheduleRestHide(deps, runtime);
}

function evaluateHover(deps: TransitControllerDeps, runtime: TransitRuntime, event: MouseEvent) {
  const cached = runtime.decisionCache.get(event);
  if (cached !== undefined) return cached;
  const point: Point = [event.clientX, event.clientY];
  runtime.lastPoint = point;
  const finish = (shouldHide: boolean) => {
    runtime.decisionCache.set(event, shouldHide);
    return shouldHide;
  };
  const zone = isInsideTreeOrDisclosure(deps, point, event.target);
  if (zone === "menu") {
    runtime.anchorPoint = null;
    clearTransitState(deps, runtime);
    return finish(false);
  }
  if (zone === "trigger") {
    if (isMousePointer(runtime.lastPointerType)) runtime.anchorPoint = point;
    clearTransitState(deps, runtime);
    return finish(false);
  }
  if (isPointInCorridor(deps, runtime, point)) {
    enterCorridor(deps, runtime, point);
    return finish(false);
  }
  clearTransitState(deps, runtime);
  runtime.anchorPoint = null;
  return finish(true);
}

export function createSafeTransitController(deps: TransitControllerDeps): TransitController {
  const runtime: TransitRuntime = {
    anchorPoint: null,
    lastPoint: null,
    lastPointerType: deps.triggerPointer?.lastPointerTypeRef.current ?? "mouse",
    inTransit: false,
    restTimer: null,
    decisionCache: new WeakMap<MouseEvent, boolean>(),
  };

  const isEventInCorridor = (event: MouseEvent) => {
    const point: Point = [event.clientX, event.clientY];
    const relevantTarget =
      event.type === "mouseout" || event.type === "mouseleave" ? event.relatedTarget : event.target;
    return (
      isInsideTreeOrDisclosure(deps, point, relevantTarget) === "outside" &&
      isPointInCorridor(deps, runtime, point)
    );
  };

  return {
    evaluateHoverEvent: (event) => evaluateHover(deps, runtime, event),
    isEventInCorridor,
    shouldStopHoverEvent: (event) =>
      (runtime.inTransit || isEventInCorridor(event)) && isParentMenuOrTriggerEvent(deps, event),
    isHoldingPointer: (point) => {
      const menuEl = resolveMenuElement(deps);
      if (menuEl && isPointInRect(point, menuEl.getBoundingClientRect())) return true;
      if (deps.childrenRef.current.some((child) => child.isHoldingPointer(point))) return true;
      return isPointInCorridor(deps, runtime, point);
    },
    clearTransit: () => clearTransitState(deps, runtime),
    resetTransit: () => {
      runtime.anchorPoint = null;
      clearTransitState(deps, runtime);
    },
    setPointerType: (pointerType) => {
      runtime.lastPointerType = pointerType;
      if (!isMousePointer(pointerType)) {
        runtime.anchorPoint = null;
        clearTransitState(deps, runtime);
      }
    },
    isTransitActive: () => runtime.inTransit,
    seedFromTrigger: () => {
      const pointer = deps.triggerPointer;
      if (!pointer || !isMousePointer(pointer.lastPointerTypeRef.current)) return;
      if (!pointer.lastPointRef.current) return;
      runtime.anchorPoint = pointer.lastPointRef.current;
      runtime.lastPointerType = "mouse";
    },
  };
}

export function attachSafeTransitListeners(controller: TransitController) {
  const onPointer = (event: PointerEvent) => {
    controller.setPointerType(event.pointerType);
    if (event.type === "pointerdown") controller.resetTransit();
  };
  const onMouseMove = (event: MouseEvent) => {
    const shouldHide = controller.evaluateHoverEvent(event);
    if (!shouldHide && controller.shouldStopHoverEvent(event)) event.stopPropagation();
  };
  const onSecondaryHover = (event: MouseEvent) => {
    if (controller.shouldStopHoverEvent(event)) {
      event.stopPropagation();
    }
  };
  const onReset = () => controller.resetTransit();
  const onVisibilityChange = () => {
    if (document.hidden) controller.resetTransit();
  };

  window.addEventListener("pointerdown", onPointer, true);
  window.addEventListener("pointermove", onPointer, true);
  window.addEventListener("mousemove", onMouseMove, true);
  for (const name of SECONDARY_HOVER_EVENTS) {
    window.addEventListener(name, onSecondaryHover, true);
  }
  window.addEventListener("keydown", onReset, true);
  window.addEventListener("scroll", onReset, true);
  window.addEventListener("resize", onReset, true);
  window.addEventListener("blur", onReset);
  document.addEventListener("visibilitychange", onVisibilityChange);

  return () => {
    window.removeEventListener("pointerdown", onPointer, true);
    window.removeEventListener("pointermove", onPointer, true);
    window.removeEventListener("mousemove", onMouseMove, true);
    for (const name of SECONDARY_HOVER_EVENTS) {
      window.removeEventListener(name, onSecondaryHover, true);
    }
    window.removeEventListener("keydown", onReset, true);
    window.removeEventListener("scroll", onReset, true);
    window.removeEventListener("resize", onReset, true);
    window.removeEventListener("blur", onReset);
    document.removeEventListener("visibilitychange", onVisibilityChange);
    controller.resetTransit();
  };
}

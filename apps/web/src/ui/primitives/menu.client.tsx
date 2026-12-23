import {
  Menu,
  MenuButton,
  MenuItem as AriakitMenuItem,
  MenuProvider,
  type MenuButtonProps,
  type MenuItemProps as AriakitMenuItemProps,
  type MenuProps,
  type MenuProviderProps,
  type MenuStore,
  useMenuContext,
  useStoreState,
} from "@ariakit/react";
import {
  createContext,
  forwardRef,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type RefObject,
  useContext,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
} from "react";
import {
  attachSafeTransitListeners,
  type ChildRegistration,
  createSafeTransitController,
  type MenuTriggerPointerValue,
  type SafeMenuTreeValue,
  type TransitController,
} from "@/ui/primitives/menu-safe-transit.client";
import type { Point } from "@/ui/primitives/menu-safe-triangle";

const SafeMenuTreeContext = createContext<SafeMenuTreeValue | null>(null);
const MenuTriggerPointerContext = createContext<MenuTriggerPointerValue | null>(null);

function useMenuTreeRegistry(
  menuRef: RefObject<HTMLDivElement | null>,
  parentTree: SafeMenuTreeValue | null,
) {
  const childrenRef = useRef<ChildRegistration[]>([]);
  const parentTreeRef = useRef<SafeMenuTreeValue | null>(parentTree);
  useEffect(() => {
    parentTreeRef.current = parentTree;
  }, [parentTree]);
  const [value] = useState<SafeMenuTreeValue>(() => ({
    menuElementRef: menuRef,
    get parentTree() {
      return parentTreeRef.current;
    },
    registerChild: (child) => {
      childrenRef.current = [...childrenRef.current, child];
      return () => {
        childrenRef.current = childrenRef.current.filter((entry) => entry !== child);
      };
    },
  }));
  return { childrenRef, value };
}

function useMenuTriggerPointerValue() {
  const [value] = useState<MenuTriggerPointerValue>(() => {
    const lastPointRef: { current: Point | null } = { current: null };
    const lastPointerTypeRef: { current: string } = { current: "mouse" };
    return {
      lastPointRef,
      lastPointerTypeRef,
      recordPointer: (event) => {
        if (event.pointerType) lastPointerTypeRef.current = event.pointerType;
        if (lastPointerTypeRef.current === "mouse") {
          lastPointRef.current = [event.clientX, event.clientY];
        }
      },
      resetForKeyboard: () => {
        lastPointRef.current = null;
        lastPointerTypeRef.current = "keyboard";
      },
    };
  });
  return value;
}

function useSubmenuSafeTriangle(
  store: MenuStore | undefined,
  menuRef: RefObject<HTMLDivElement | null>,
  childrenRef: RefObject<ChildRegistration[]>,
) {
  const parentTree = useContext(SafeMenuTreeContext);
  const triggerPointer = useContext(MenuTriggerPointerContext);
  const isSubmenu = Boolean(store?.parent);
  const open = useStoreState(store, "open") ?? false;
  const mounted = useStoreState(store, "mounted") ?? false;
  const controllerRef = useRef<TransitController | null>(null);

  useEffect(() => {
    if (!store || !isSubmenu || !open || !mounted) {
      controllerRef.current?.clearTransit();
      controllerRef.current = null;
      return;
    }
    const controller = createSafeTransitController({
      store,
      menuRef,
      parentTree,
      childrenRef,
      triggerPointer,
    });
    controller.seedFromTrigger();
    controllerRef.current = controller;
    const unregister = parentTree?.registerChild({
      elementRef: menuRef,
      isHoldingPointer: controller.isHoldingPointer,
    });
    const detach = attachSafeTransitListeners(controller);
    return () => {
      detach();
      unregister?.();
      controllerRef.current = null;
    };
  }, [store, isSubmenu, open, mounted, menuRef, parentTree, childrenRef, triggerPointer]);

  const hideOnHoverOutside = isSubmenu
    ? (event: MouseEvent) => {
        const controller = controllerRef.current;
        return controller ? controller.evaluateHoverEvent(event) : true;
      }
    : undefined;

  return { hideOnHoverOutside };
}

export function MenuRoot({ children, ...props }: MenuProviderProps) {
  const parentPointer = useContext(MenuTriggerPointerContext);
  const localPointer = useMenuTriggerPointerValue();
  if (parentPointer) {
    return <MenuProvider {...props}>{children}</MenuProvider>;
  }
  return (
    <MenuProvider {...props}>
      <MenuTriggerPointerContext.Provider value={localPointer}>
        {children}
      </MenuTriggerPointerContext.Provider>
    </MenuProvider>
  );
}

function useKeyboardResetHandler<T>(onKeyDown: ((event: T) => void) | undefined) {
  const pointer = useContext(MenuTriggerPointerContext);
  return (event: T) => {
    pointer?.resetForKeyboard();
    onKeyDown?.(event);
  };
}

export function MenuTrigger({
  children,
  onKeyDown,
  ...props
}: Omit<MenuButtonProps, "onKeyDown"> & {
  onKeyDown?: (event: ReactKeyboardEvent<HTMLElement>) => void;
}) {
  const handleKeyDown = useKeyboardResetHandler<ReactKeyboardEvent<HTMLElement>>(onKeyDown);
  return (
    <MenuButton {...props} onKeyDown={handleKeyDown}>
      {children}
    </MenuButton>
  );
}

export const MenuDropdown = forwardRef<HTMLDivElement, MenuProps>(function MenuDropdown(
  { children, hideOnHoverOutside: hideProp, disablePointerEventsOnApproach, onKeyDown, ...props },
  ref,
) {
  const store = useMenuContext();
  const parentTree = useContext(SafeMenuTreeContext);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const { childrenRef, value } = useMenuTreeRegistry(menuRef, parentTree);
  const { hideOnHoverOutside } = useSubmenuSafeTriangle(store, menuRef, childrenRef);
  const isSubmenu = Boolean(store?.parent);
  useImperativeHandle<HTMLDivElement | null, HTMLDivElement | null>(ref, () => menuRef.current);
  const handleKeyDown =
    useKeyboardResetHandler<Parameters<NonNullable<MenuProps["onKeyDown"]>>[0]>(onKeyDown);

  return (
    <Menu
      {...props}
      ref={menuRef}
      onKeyDown={handleKeyDown}
      disablePointerEventsOnApproach={isSubmenu ? false : disablePointerEventsOnApproach}
      hideOnHoverOutside={hideProp ?? hideOnHoverOutside}
    >
      <SafeMenuTreeContext.Provider value={value}>{children}</SafeMenuTreeContext.Provider>
    </Menu>
  );
});

export type SharedMenuItemProps = Omit<AriakitMenuItemProps, "store"> & {
  store?: MenuStore;
  subTrigger?: boolean;
  children?: ReactNode;
};

function useSubTriggerPointerHandlers(
  onPointerMove: AriakitMenuItemProps["onPointerMove"],
  onPointerDown: AriakitMenuItemProps["onPointerDown"],
  onMouseMove: AriakitMenuItemProps["onMouseMove"],
  onKeyDown: AriakitMenuItemProps["onKeyDown"],
) {
  const pointer = useContext(MenuTriggerPointerContext);
  const handlePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    pointer?.recordPointer({
      clientX: event.clientX,
      clientY: event.clientY,
      pointerType: event.pointerType,
    });
    onPointerMove?.(event);
  };
  const handlePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    pointer?.recordPointer({
      clientX: event.clientX,
      clientY: event.clientY,
      pointerType: event.pointerType,
    });
    onPointerDown?.(event);
  };
  const handleMouseMove = (event: ReactMouseEvent<HTMLDivElement>) => {
    pointer?.recordPointer({ clientX: event.clientX, clientY: event.clientY });
    onMouseMove?.(event);
  };
  const handleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    pointer?.resetForKeyboard();
    onKeyDown?.(event);
  };
  return { handlePointerMove, handlePointerDown, handleMouseMove, handleKeyDown };
}

export const MenuItem = forwardRef<HTMLDivElement, SharedMenuItemProps>(function MenuItem(
  {
    subTrigger,
    focusOnHover,
    onMouseDown,
    onPointerMove,
    onPointerDown,
    onMouseMove,
    onKeyDown,
    children,
    className,
    disabled,
    onClick,
    ...props
  },
  ref,
) {
  const { handlePointerMove, handlePointerDown, handleMouseMove, handleKeyDown } =
    useSubTriggerPointerHandlers(onPointerMove, onPointerDown, onMouseMove, onKeyDown);
  if (subTrigger) {
    const item = (
      <AriakitMenuItem
        focusOnHover={focusOnHover}
        onMouseDown={onMouseDown}
        onPointerMove={handlePointerMove}
        onPointerDown={handlePointerDown}
        onMouseMove={handleMouseMove}
        onKeyDown={handleKeyDown}
      />
    );
    return (
      <MenuButton
        {...props}
        render={item}
        className={className}
        ref={ref}
        onClick={onClick}
        disabled={disabled}
      >
        {children}
      </MenuButton>
    );
  }
  return (
    <AriakitMenuItem
      {...props}
      className={className}
      ref={ref}
      onClick={onClick}
      disabled={disabled}
      focusOnHover={focusOnHover}
      onMouseDown={onMouseDown}
      onPointerMove={onPointerMove}
      onPointerDown={onPointerDown}
      onMouseMove={onMouseMove}
      onKeyDown={handleKeyDown}
    >
      {children}
    </AriakitMenuItem>
  );
});

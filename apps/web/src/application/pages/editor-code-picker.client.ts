import {
  type CodeLanguageDefinition,
  filterCodeLanguages,
  getCodeLanguageLabel,
  normalizeCodeLanguage,
} from "@/application/pages/code-languages";

const SVG_NS = "http://www.w3.org/2000/svg";
const IME_KEYS = new Set(["Enter", "ArrowUp", "ArrowDown", "Escape"]);
const POPOVER_MAX_HEIGHT_PX = 260;
const POPOVER_MIN_HEIGHT_PX = 120;
const POPOVER_EDGE_MARGIN_PX = 8;
let nextPickerId = 0;

function isImeKeyEvent(event: KeyboardEvent): boolean {
  return (
    event.key === "Process" ||
    Reflect.get(event, "keyCode") === 229 ||
    (event.isComposing && IME_KEYS.has(event.key))
  );
}

function createChevronSvg(): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("width", "12");
  svg.setAttribute("height", "12");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.8");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  const path = document.createElementNS(SVG_NS, "path");
  path.setAttribute("d", "m6 9 6 6 6-6");
  svg.appendChild(path);
  return svg;
}

function preventMouseDown(event: MouseEvent): void {
  event.preventDefault();
}

export type LanguagePickerHandle = {
  dom: HTMLElement;
  trigger: HTMLButtonElement;
  setLanguage: (language: string) => void;
  setEditable: (editable: boolean) => void;
  destroy: () => void;
};

type PickerState = {
  idPrefix: string;
  selectedId: string;
  editable: boolean;
  open: boolean;
  activeIndex: number;
  items: CodeLanguageDefinition[];
};

function createPickerElements(idPrefix: string) {
  const wrapper = document.createElement("div");
  wrapper.className = "bn-code-lang-wrapper";

  const trigger = document.createElement("button");
  trigger.type = "button";
  trigger.className = "bn-code-lang-trigger";
  trigger.setAttribute("aria-haspopup", "listbox");
  const listId = `${idPrefix}-list`;
  trigger.setAttribute("aria-controls", listId);
  const labelSpan = document.createElement("span");
  labelSpan.className = "bn-code-lang-label";
  trigger.append(labelSpan, createChevronSvg());
  wrapper.appendChild(trigger);

  const popover = document.createElement("div");
  popover.className = "bn-code-lang-popover";
  popover.hidden = true;

  const search = document.createElement("input");
  search.type = "search";
  search.className = "bn-code-lang-search";
  search.setAttribute("role", "combobox");
  search.setAttribute("aria-autocomplete", "list");
  search.setAttribute("aria-controls", listId);
  search.setAttribute("aria-expanded", "false");
  search.setAttribute("aria-label", "言語を検索");
  search.placeholder = "言語を検索…";

  const list = document.createElement("ul");
  list.id = listId;
  list.className = "bn-code-lang-list";
  list.setAttribute("role", "listbox");
  list.setAttribute("aria-label", "コード言語一覧");

  popover.append(search, list);
  wrapper.appendChild(popover);
  return { wrapper, trigger, labelSpan, popover, search, list };
}

function syncActiveDescendant(search: HTMLInputElement, state: PickerState): void {
  const target = state.open ? state.items.at(state.activeIndex) : undefined;
  if (target) {
    search.setAttribute("aria-activedescendant", `${state.idPrefix}-opt-${target.id}`);
  } else {
    search.removeAttribute("aria-activedescendant");
  }
}

function renderOptions(
  list: HTMLUListElement,
  search: HTMLInputElement,
  state: PickerState,
  onPick: (id: string) => void,
): void {
  list.replaceChildren();
  if (state.items.length === 0) {
    const empty = document.createElement("li");
    empty.className = "bn-code-lang-empty";
    empty.textContent = "一致する言語がありません";
    list.appendChild(empty);
    syncActiveDescendant(search, state);
    return;
  }
  state.items.forEach((item, index) => {
    const li = document.createElement("li");
    const button = document.createElement("button");
    button.id = `${state.idPrefix}-opt-${item.id}`;
    button.type = "button";
    button.className = "bn-code-lang-option";
    button.setAttribute("role", "option");
    button.setAttribute("aria-selected", String(item.id === state.selectedId));
    if (index === state.activeIndex) button.setAttribute("data-active-item", "true");
    button.textContent = item.name;
    button.addEventListener("mousedown", preventMouseDown);
    button.addEventListener("click", (event) => {
      event.stopPropagation();
      onPick(item.id);
    });
    li.appendChild(button);
    list.appendChild(li);
  });
  syncActiveDescendant(search, state);
}

function updateTrigger(
  trigger: HTMLButtonElement,
  labelSpan: HTMLSpanElement,
  search: HTMLInputElement,
  state: PickerState,
): void {
  const label = getCodeLanguageLabel(state.selectedId);
  labelSpan.textContent = label;
  trigger.disabled = !state.editable;
  trigger.setAttribute("aria-expanded", String(state.open));
  search.setAttribute("aria-expanded", String(state.open));
  syncActiveDescendant(search, state);
  trigger.setAttribute(
    "aria-label",
    state.editable ? `コード言語を選択: ${label}` : `コード言語: ${label}`,
  );
}

function createSearchKeyHandler(
  state: PickerState,
  elements: Pick<ReturnType<typeof createPickerElements>, "list" | "search">,
  onPick: (id: string) => void,
  onClose: () => void,
) {
  const { list, search } = elements;
  return (event: KeyboardEvent) => {
    if (isImeKeyEvent(event)) {
      event.stopPropagation();
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      onClose();
      return;
    }
    if (event.key === "ArrowDown" && state.items.length > 0) {
      event.preventDefault();
      event.stopPropagation();
      state.activeIndex = (state.activeIndex + 1) % state.items.length;
      renderOptions(list, search, state, onPick);
      return;
    }
    if (event.key === "ArrowUp" && state.items.length > 0) {
      event.preventDefault();
      event.stopPropagation();
      state.activeIndex = (state.activeIndex - 1 + state.items.length) % state.items.length;
      renderOptions(list, search, state, onPick);
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      event.stopPropagation();
      const target = state.items.at(state.activeIndex);
      if (target) onPick(target.id);
    }
  };
}

function bindPickerControls(
  elements: ReturnType<typeof createPickerElements>,
  handlers: {
    onTriggerClick: (event: MouseEvent) => void;
    onSearchInput: () => void;
    onSearchKeyDown: (event: KeyboardEvent) => void;
    onDocPointerDown: (event: PointerEvent) => void;
    onWrapperFocusOut: (event: FocusEvent) => void;
  },
) {
  elements.trigger.addEventListener("mousedown", preventMouseDown);
  elements.trigger.addEventListener("click", handlers.onTriggerClick);
  elements.search.addEventListener("input", handlers.onSearchInput);
  elements.search.addEventListener("keydown", handlers.onSearchKeyDown);
  elements.wrapper.addEventListener("focusout", handlers.onWrapperFocusOut);
  return () => {
    document.removeEventListener("pointerdown", handlers.onDocPointerDown, true);
    elements.trigger.removeEventListener("mousedown", preventMouseDown);
    elements.trigger.removeEventListener("click", handlers.onTriggerClick);
    elements.search.removeEventListener("input", handlers.onSearchInput);
    elements.search.removeEventListener("keydown", handlers.onSearchKeyDown);
    elements.wrapper.removeEventListener("focusout", handlers.onWrapperFocusOut);
  };
}

function positionPopover(trigger: HTMLButtonElement, popover: HTMLElement): void {
  const rect = trigger.getBoundingClientRect();
  const vv = window.visualViewport;
  const visibleTop = vv?.offsetTop ?? 0;
  const rawBottom = vv ? vv.offsetTop + vv.height : window.innerHeight;
  const mobileToolbar = trigger.ownerDocument.querySelector(
    '.bn-mobile-formatting-toolbar, [data-testid="compact-editor-dock"]',
  );
  const toolbarTop = mobileToolbar?.getBoundingClientRect().top;
  const visibleBottom = Math.min(rawBottom, toolbarTop ?? rawBottom);
  const spaceBelow = visibleBottom - rect.bottom - POPOVER_EDGE_MARGIN_PX;
  const spaceAbove = rect.top - visibleTop - POPOVER_EDGE_MARGIN_PX;
  const placeTop = spaceBelow < POPOVER_MAX_HEIGHT_PX && spaceAbove > spaceBelow;
  const available = placeTop ? spaceAbove : spaceBelow;
  const maxHeight = Math.max(
    POPOVER_MIN_HEIGHT_PX,
    Math.min(POPOVER_MAX_HEIGHT_PX, Math.floor(available)),
  );
  popover.setAttribute("data-placement", placeTop ? "top" : "bottom");
  popover.style.setProperty("--bn-code-lang-popover-max-height", `${maxHeight}px`);
}

function attachOpenPopoverListeners(
  onDocPointerDown: (event: PointerEvent) => void,
  reposition: () => void,
): () => void {
  document.addEventListener("pointerdown", onDocPointerDown, true);
  window.addEventListener("resize", reposition);
  window.addEventListener("scroll", reposition, { capture: true, passive: true });
  window.visualViewport?.addEventListener("resize", reposition);
  window.visualViewport?.addEventListener("scroll", reposition);
  return () => {
    document.removeEventListener("pointerdown", onDocPointerDown, true);
    window.removeEventListener("resize", reposition);
    window.removeEventListener("scroll", reposition, true);
    window.visualViewport?.removeEventListener("resize", reposition);
    window.visualViewport?.removeEventListener("scroll", reposition);
  };
}

function createPopoverController(
  state: PickerState,
  elements: ReturnType<typeof createPickerElements>,
  pickLanguage: (id: string) => void,
) {
  const { wrapper, trigger, labelSpan, popover, search, list } = elements;
  let detachOpenListeners: (() => void) | null = null;
  let focusOutFrame: number | null = null;
  const cancelFocusOut = () => {
    if (focusOutFrame !== null) {
      window.cancelAnimationFrame(focusOutFrame);
      focusOutFrame = null;
    }
  };
  const reposition = () => {
    if (state.open) positionPopover(trigger, popover);
  };
  const closePopover = (restoreFocus: boolean) => {
    cancelFocusOut();
    if (!state.open) return;
    state.open = false;
    popover.hidden = true;
    detachOpenListeners?.();
    detachOpenListeners = null;
    updateTrigger(trigger, labelSpan, search, state);
    if (restoreFocus && !trigger.disabled) trigger.focus();
  };
  const onDocPointerDown = (event: PointerEvent) => {
    if (state.open && !event.composedPath().includes(wrapper)) {
      closePopover(false);
    }
  };
  const onWrapperFocusOut = (event: FocusEvent) => {
    if (!state.open) return;
    if (event.relatedTarget instanceof Node && wrapper.contains(event.relatedTarget)) return;
    // Defer close so iOS Safari tap/clear transitions (relatedTarget: null) can deliver click first.
    cancelFocusOut();
    focusOutFrame = window.requestAnimationFrame(() => {
      focusOutFrame = null;
      if (!state.open) return;
      const active = document.activeElement;
      if (active instanceof Node && wrapper.contains(active)) return;
      closePopover(false);
    });
  };
  const openPopover = () => {
    if (!state.editable || state.open) return;
    state.open = true;
    search.value = "";
    state.items = filterCodeLanguages("");
    const currentIndex = state.items.findIndex((item) => item.id === state.selectedId);
    state.activeIndex = currentIndex >= 0 ? currentIndex : 0;
    renderOptions(list, search, state, pickLanguage);
    popover.hidden = false;
    positionPopover(trigger, popover);
    detachOpenListeners = attachOpenPopoverListeners(onDocPointerDown, reposition);
    updateTrigger(trigger, labelSpan, search, state);
    search.focus();
  };
  const cleanup = () => {
    cancelFocusOut();
    detachOpenListeners?.();
    detachOpenListeners = null;
  };
  return { openPopover, closePopover, onDocPointerDown, onWrapperFocusOut, cleanup };
}

/** Create a searchable, IME-safe language picker controller for a code block header. */
export function createLanguagePicker(
  initialLanguage: string,
  initialEditable: boolean,
  onSelect: (languageId: string) => void,
): LanguagePickerHandle {
  const idPrefix = `bn-code-lang-${++nextPickerId}`;
  const state: PickerState = {
    idPrefix,
    selectedId: normalizeCodeLanguage(initialLanguage),
    editable: initialEditable,
    open: false,
    activeIndex: 0,
    items: filterCodeLanguages(""),
  };
  const elements = createPickerElements(idPrefix);
  const { wrapper, trigger, labelSpan, search, list } = elements;
  let closeRef: (restoreFocus: boolean) => void = () => {
    state.open = false;
  };
  const pickLanguage = (id: string) => {
    state.selectedId = normalizeCodeLanguage(id);
    closeRef(true);
    onSelect(state.selectedId);
  };
  const ctl = createPopoverController(state, elements, pickLanguage);
  closeRef = ctl.closePopover;

  updateTrigger(trigger, labelSpan, search, state);
  const unbind = bindPickerControls(elements, {
    onTriggerClick: (event) => {
      event.stopPropagation();
      if (state.open) ctl.closePopover(true);
      else ctl.openPopover();
    },
    onSearchInput: () => {
      state.items = filterCodeLanguages(search.value);
      state.activeIndex = 0;
      renderOptions(list, search, state, pickLanguage);
    },
    onSearchKeyDown: createSearchKeyHandler(state, elements, pickLanguage, () =>
      ctl.closePopover(true),
    ),
    onDocPointerDown: ctl.onDocPointerDown,
    onWrapperFocusOut: ctl.onWrapperFocusOut,
  });

  return {
    dom: wrapper,
    trigger,
    setLanguage(language) {
      state.selectedId = normalizeCodeLanguage(language);
      updateTrigger(trigger, labelSpan, search, state);
    },
    setEditable(editable) {
      state.editable = editable;
      if (!editable) ctl.closePopover(false);
      updateTrigger(trigger, labelSpan, search, state);
    },
    destroy() {
      ctl.cleanup();
      unbind();
    },
  };
}

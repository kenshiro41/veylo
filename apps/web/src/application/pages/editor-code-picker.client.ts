import {
  type CodeLanguageDefinition,
  filterCodeLanguages,
  getCodeLanguageLabel,
  normalizeCodeLanguage,
} from "@/application/pages/code-languages";

const SVG_NS = "http://www.w3.org/2000/svg";
const IME_KEYS = new Set(["Enter", "ArrowUp", "ArrowDown", "Escape"]);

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
  selectedId: string;
  editable: boolean;
  open: boolean;
  activeIndex: number;
  items: CodeLanguageDefinition[];
};

function createPickerElements() {
  const wrapper = document.createElement("div");
  wrapper.className = "bn-code-lang-wrapper";

  const trigger = document.createElement("button");
  trigger.type = "button";
  trigger.className = "bn-code-lang-trigger";
  trigger.setAttribute("aria-haspopup", "listbox");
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
  search.setAttribute("aria-label", "言語を検索");
  search.placeholder = "言語を検索…";

  const list = document.createElement("ul");
  list.className = "bn-code-lang-list";
  list.setAttribute("role", "listbox");
  list.setAttribute("aria-label", "コード言語一覧");

  popover.append(search, list);
  wrapper.appendChild(popover);
  return { wrapper, trigger, labelSpan, popover, search, list };
}

function renderOptions(
  list: HTMLUListElement,
  state: PickerState,
  onPick: (id: string) => void,
): void {
  list.replaceChildren();
  if (state.items.length === 0) {
    const empty = document.createElement("li");
    empty.className = "bn-code-lang-empty";
    empty.textContent = "一致する言語がありません";
    list.appendChild(empty);
    return;
  }
  state.items.forEach((item, index) => {
    const li = document.createElement("li");
    const button = document.createElement("button");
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
}

function updateTrigger(
  trigger: HTMLButtonElement,
  labelSpan: HTMLSpanElement,
  state: PickerState,
): void {
  const label = getCodeLanguageLabel(state.selectedId);
  labelSpan.textContent = label;
  trigger.disabled = !state.editable;
  trigger.setAttribute("aria-expanded", String(state.open));
  trigger.setAttribute(
    "aria-label",
    state.editable ? `コード言語を選択: ${label}` : `コード言語: ${label}`,
  );
}

function createSearchKeyHandler(
  state: PickerState,
  list: HTMLUListElement,
  onPick: (id: string) => void,
  onClose: () => void,
) {
  return (event: KeyboardEvent) => {
    if ((event.isComposing || event.key === "Process") && IME_KEYS.has(event.key)) {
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
      renderOptions(list, state, onPick);
      return;
    }
    if (event.key === "ArrowUp" && state.items.length > 0) {
      event.preventDefault();
      event.stopPropagation();
      state.activeIndex = (state.activeIndex - 1 + state.items.length) % state.items.length;
      renderOptions(list, state, onPick);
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
  },
) {
  elements.trigger.addEventListener("mousedown", preventMouseDown);
  elements.trigger.addEventListener("click", handlers.onTriggerClick);
  elements.search.addEventListener("input", handlers.onSearchInput);
  elements.search.addEventListener("keydown", handlers.onSearchKeyDown);
  return () => {
    document.removeEventListener("pointerdown", handlers.onDocPointerDown, true);
    elements.trigger.removeEventListener("mousedown", preventMouseDown);
    elements.trigger.removeEventListener("click", handlers.onTriggerClick);
    elements.search.removeEventListener("input", handlers.onSearchInput);
    elements.search.removeEventListener("keydown", handlers.onSearchKeyDown);
  };
}

/** Create a searchable, IME-safe language picker controller for a code block header. */
export function createLanguagePicker(
  initialLanguage: string,
  initialEditable: boolean,
  onSelect: (languageId: string) => void,
): LanguagePickerHandle {
  const state: PickerState = {
    selectedId: normalizeCodeLanguage(initialLanguage),
    editable: initialEditable,
    open: false,
    activeIndex: 0,
    items: filterCodeLanguages(""),
  };
  const elements = createPickerElements();
  const { wrapper, trigger, labelSpan, popover, search, list } = elements;

  const onDocPointerDown = (event: PointerEvent) => {
    if (state.open && event.target instanceof Node && !wrapper.contains(event.target)) {
      closePopover(false);
    }
  };
  const closePopover = (restoreFocus: boolean) => {
    if (!state.open) return;
    state.open = false;
    popover.hidden = true;
    document.removeEventListener("pointerdown", onDocPointerDown, true);
    updateTrigger(trigger, labelSpan, state);
    if (restoreFocus && !trigger.disabled) trigger.focus();
  };
  const pickLanguage = (id: string) => {
    state.selectedId = normalizeCodeLanguage(id);
    closePopover(true);
    onSelect(state.selectedId);
  };
  const openPopover = () => {
    if (!state.editable || state.open) return;
    state.open = true;
    search.value = "";
    state.items = filterCodeLanguages("");
    const currentIndex = state.items.findIndex((item) => item.id === state.selectedId);
    state.activeIndex = currentIndex >= 0 ? currentIndex : 0;
    renderOptions(list, state, pickLanguage);
    popover.hidden = false;
    document.addEventListener("pointerdown", onDocPointerDown, true);
    updateTrigger(trigger, labelSpan, state);
    search.focus();
  };

  updateTrigger(trigger, labelSpan, state);
  const unbind = bindPickerControls(elements, {
    onTriggerClick: (event) => {
      event.stopPropagation();
      if (state.open) closePopover(true);
      else openPopover();
    },
    onSearchInput: () => {
      state.items = filterCodeLanguages(search.value);
      state.activeIndex = 0;
      renderOptions(list, state, pickLanguage);
    },
    onSearchKeyDown: createSearchKeyHandler(state, list, pickLanguage, () => closePopover(true)),
    onDocPointerDown,
  });

  return {
    dom: wrapper,
    trigger,
    setLanguage(language) {
      state.selectedId = normalizeCodeLanguage(language);
      updateTrigger(trigger, labelSpan, state);
    },
    setEditable(editable) {
      state.editable = editable;
      if (!editable) closePopover(false);
      updateTrigger(trigger, labelSpan, state);
    },
    destroy: unbind,
  };
}

import { createCodeBlockSpec } from "@blocknote/core";
import {
  SUPPORTED_CODE_LANGUAGES,
  normalizeCodeLanguage,
} from "@/application/pages/code-languages";
import { createLanguagePicker } from "@/application/pages/editor-code-picker.client";

const SVG_NS = "http://www.w3.org/2000/svg";
const COPY_RESET_MS = 2000;

const ICON_PATHS = {
  wrap: "M3 6h18 M3 12h15a3 3 0 1 1 0 6h-4 m2-2-2 2 2 2 M3 18h7",
  copy: "M9 9h10a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H9a2 2 0 0 1-2-2V11a2 2 0 0 1 2-2z M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1",
  check: "m5 12 4 4L19 6",
} as const;

function createSvgIcon(name: keyof typeof ICON_PATHS, size = 14): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("width", String(size));
  svg.setAttribute("height", String(size));
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.7");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  const path = document.createElementNS(SVG_NS, "path");
  path.setAttribute("d", ICON_PATHS[name]);
  svg.appendChild(path);
  return svg;
}

function setSvgPath(svg: SVGSVGElement, name: keyof typeof ICON_PATHS): void {
  const path = svg.querySelector("path");
  if (path) path.setAttribute("d", ICON_PATHS[name]);
}

function preventMouseDown(event: MouseEvent): void {
  event.preventDefault();
}

export function observeEditable(
  editor: { domElement?: HTMLElement | null },
  root: Element,
  onChange: () => void,
): () => void {
  let active = true;
  let observer: MutationObserver | undefined;
  const attach = () => {
    if (!active || observer) return;
    const host = editor.domElement ?? root.closest(".bn-editor");
    if (!host) return;
    observer = new MutationObserver(onChange);
    observer.observe(host, { attributes: true, attributeFilter: ["contenteditable"] });
  };
  attach();
  if (!observer) queueMicrotask(attach);
  return () => {
    active = false;
    observer?.disconnect();
    observer = undefined;
  };
}

function copyCodeText(value: string): Promise<void> {
  const clipboard: Partial<Pick<Clipboard, "writeText">> | undefined =
    typeof navigator === "undefined" ? undefined : navigator.clipboard;
  if (!clipboard || typeof clipboard.writeText !== "function") {
    return Promise.reject(new Error("Clipboard unavailable"));
  }
  return clipboard.writeText(value);
}

const baseCodeBlock = createCodeBlockSpec({
  defaultLanguage: "text",
  supportedLanguages: SUPPORTED_CODE_LANGUAGES,
});

function createStatusAnnouncer(getLiveHost: () => HTMLElement) {
  let statusEl: HTMLSpanElement | undefined;
  return {
    announce(message: string) {
      if (!message) {
        if (statusEl) statusEl.textContent = "";
        return;
      }
      if (!statusEl) {
        statusEl = document.createElement("span");
        statusEl.setAttribute("role", "status");
        statusEl.setAttribute("aria-live", "polite");
        statusEl.setAttribute("aria-atomic", "true");
        statusEl.setAttribute("data-code-copy-status", "true");
        Object.assign(statusEl.style, {
          position: "fixed",
          width: "1px",
          height: "1px",
          margin: "-1px",
          padding: "0",
          overflow: "hidden",
          border: "0",
          clipPath: "inset(50%)",
          whiteSpace: "nowrap",
          pointerEvents: "none",
        });
        getLiveHost().appendChild(statusEl);
      }
      statusEl.textContent = message;
    },
    destroy() {
      statusEl?.remove();
      statusEl = undefined;
    },
  };
}

function createActionButtons(
  pre: HTMLPreElement,
  code: HTMLElement,
  getLiveHost: () => HTMLElement,
) {
  const actions = document.createElement("div");
  actions.className = "bn-code-actions";

  const wrapBtn = document.createElement("button");
  wrapBtn.type = "button";
  wrapBtn.className = "bn-code-action-btn bn-code-wrap-btn";
  wrapBtn.setAttribute("aria-pressed", "false");
  wrapBtn.setAttribute("aria-label", "折り返しを切り替え");
  const wrapLabel = document.createElement("span");
  wrapLabel.textContent = "折り返し";
  wrapBtn.append(createSvgIcon("wrap"), wrapLabel);

  const copyBtn = document.createElement("button");
  copyBtn.type = "button";
  copyBtn.className = "bn-code-action-btn bn-code-copy-btn";
  copyBtn.setAttribute("aria-label", "コードをコピー");
  const copyIcon = createSvgIcon("copy");
  const copyLabel = document.createElement("span");
  copyLabel.textContent = "コピー";
  copyBtn.append(copyIcon, copyLabel);

  const announcer = createStatusAnnouncer(getLiveHost);

  let active = true;
  let copyTimer: ReturnType<typeof setTimeout> | undefined;
  let wrapped = false;

  const handleWrapClick = (event: MouseEvent) => {
    event.stopPropagation();
    wrapped = !wrapped;
    if (wrapped) pre.setAttribute("data-code-wrap", "true");
    else pre.removeAttribute("data-code-wrap");
    wrapBtn.setAttribute("aria-pressed", String(wrapped));
  };

  const setCopyAppearance = (copied: boolean) => {
    copyLabel.textContent = copied ? "コピー済み" : "コピー";
    setSvgPath(copyIcon, copied ? "check" : "copy");
  };

  const resetCopy = () => {
    if (!active) return;
    setCopyAppearance(false);
    announcer.announce("");
    copyTimer = undefined;
  };

  const showCopyStatus = (copied: boolean) => {
    if (!active) return;
    if (copyTimer) clearTimeout(copyTimer);
    setCopyAppearance(copied);
    announcer.announce(copied ? "コードをコピーしました" : "コピーできませんでした");
    copyTimer = setTimeout(resetCopy, COPY_RESET_MS);
  };

  const handleCopyClick = (event: MouseEvent) => {
    event.stopPropagation();
    const raw = code.textContent;
    copyCodeText(raw).then(
      () => showCopyStatus(true),
      () => showCopyStatus(false),
    );
  };

  wrapBtn.addEventListener("mousedown", preventMouseDown);
  wrapBtn.addEventListener("click", handleWrapClick);
  copyBtn.addEventListener("mousedown", preventMouseDown);
  copyBtn.addEventListener("click", handleCopyClick);

  actions.append(wrapBtn, copyBtn);
  return {
    dom: actions,
    destroy() {
      active = false;
      if (copyTimer) clearTimeout(copyTimer);
      copyTimer = undefined;
      announcer.destroy();
      wrapBtn.removeEventListener("mousedown", preventMouseDown);
      wrapBtn.removeEventListener("click", handleWrapClick);
      copyBtn.removeEventListener("mousedown", preventMouseDown);
      copyBtn.removeEventListener("click", handleCopyClick);
    },
  };
}

const baseRender = baseCodeBlock.implementation.render;

const renderCodeBlock: NonNullable<typeof baseRender> = function (block, editor) {
  if (!baseRender) {
    throw new Error("codeBlock renderer is unavailable");
  }
  const normalizedLanguage = normalizeCodeLanguage(block.props.language);
  const normalizedBlock =
    normalizedLanguage === block.props.language
      ? block
      : { ...block, props: { ...block.props, language: normalizedLanguage } };
  const view = baseRender.call(this, normalizedBlock, editor);
  const root = view.dom instanceof HTMLElement ? view.dom : null;
  const pre = root?.querySelector("pre") ?? null;
  const code = view.contentDOM ?? pre?.querySelector("code") ?? null;
  if (!root || !pre || !code) return view;

  // Replace BlockNote's built-in hover-only <select> wrapper with Veylo's accessible header.
  const builtInSelectWrapper = pre.previousElementSibling;
  if (builtInSelectWrapper?.querySelector("select")) builtInSelectWrapper.remove();

  pre.classList.add("bn-code-pre");

  const header = document.createElement("div");
  header.className = "bn-code-header";
  header.setAttribute("contenteditable", "false");

  const picker = createLanguagePicker(normalizedLanguage, editor.isEditable, (nextLanguage) => {
    if (!editor.isEditable) return;
    editor.updateBlock(block.id, { props: { language: nextLanguage } });
  });
  const actions = createActionButtons(
    pre,
    code,
    () => editor.domElement?.parentElement ?? document.body,
  );
  header.append(picker.dom, actions.dom);
  root.insertBefore(header, pre);

  const stopEditable = observeEditable(editor, header, () => {
    picker.setEditable(editor.isEditable);
  });

  return {
    ...view,
    update(node) {
      if (node.type.name !== "codeBlock") return false;
      const baseUpdated = view.update?.(node);
      if (baseUpdated === false) return false;
      const nextLanguage = normalizeCodeLanguage(node.attrs.language);
      if (nextLanguage === "text") root.removeAttribute("data-language");
      else root.setAttribute("data-language", nextLanguage);
      picker.setLanguage(nextLanguage);
      picker.setEditable(editor.isEditable);
      return true;
    },
    ignoreMutation(mutation) {
      if (header.contains(mutation.target)) return true;
      if (
        mutation.type === "attributes" &&
        ((mutation.target === pre && mutation.attributeName === "data-code-wrap") ||
          (mutation.target === root && mutation.attributeName === "data-language"))
      ) {
        return true;
      }
      return view.ignoreMutation?.(mutation) ?? false;
    },
    destroy() {
      stopEditable();
      picker.destroy();
      actions.destroy();
      view.destroy?.();
    },
  };
};

export const editorCodeBlockSpec: typeof baseCodeBlock = {
  ...baseCodeBlock,
  implementation: {
    ...baseCodeBlock.implementation,
    render: renderCodeBlock,
  },
};

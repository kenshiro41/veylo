export type ActiveInlineMathEdit = {
  anchor: HTMLElement;
  pos: number;
  latex: string;
};

type MathEditorStore = {
  blockOpeners: Map<string, () => void>;
  pendingBlockOpenId: string | null;
  inlineEdit: ActiveInlineMathEdit | null;
  listeners: Set<() => void>;
};

const stores = new WeakMap<object, MathEditorStore>();

function getStore(editor: object): MathEditorStore {
  let store = stores.get(editor);
  if (!store) {
    store = {
      blockOpeners: new Map(),
      pendingBlockOpenId: null,
      inlineEdit: null,
      listeners: new Set(),
    };
    stores.set(editor, store);
  }
  return store;
}

function notify(store: MathEditorStore): void {
  for (const listener of store.listeners) listener();
}

/** Register a mounted math block's edit-mode opener so fresh insertions can open immediately. */
export function registerMathBlockOpener(
  editor: object,
  blockId: string,
  open: () => void,
): () => void {
  const store = getStore(editor);
  store.blockOpeners.set(blockId, open);
  if (store.pendingBlockOpenId === blockId) {
    store.pendingBlockOpenId = null;
    queueMicrotask(open);
  }
  return () => {
    if (store.blockOpeners.get(blockId) === open) {
      store.blockOpeners.delete(blockId);
    }
  };
}

/** Request opening a newly inserted or targeted math block's inline editor. */
export function requestOpenMathBlockEditor(editor: object, blockId: string): void {
  const store = getStore(editor);
  const opener = store.blockOpeners.get(blockId);
  if (opener) {
    store.pendingBlockOpenId = null;
    opener();
    return;
  }
  store.pendingBlockOpenId = blockId;
}

/** Open the inline math edit popover for an existing inlineMath ProseMirror node. */
export function openInlineMathEdit(editor: object, target: ActiveInlineMathEdit): void {
  const store = getStore(editor);
  store.inlineEdit = target;
  notify(store);
}

/** Close the inline math edit popover without mutating the document. */
export function closeInlineMathEdit(editor: object): void {
  const store = getStore(editor);
  if (store.inlineEdit === null) return;
  store.inlineEdit = null;
  notify(store);
}

/** Read current inline math edit popover state. */
export function getInlineMathEdit(editor: object): ActiveInlineMathEdit | null {
  return getStore(editor).inlineEdit;
}

/** Subscribe to inline math edit popover state changes. */
export function subscribeInlineMathEdit(editor: object, listener: () => void): () => void {
  const store = getStore(editor);
  store.listeners.add(listener);
  return () => {
    store.listeners.delete(listener);
  };
}

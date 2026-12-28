type PoolEntry = {
  promise: Promise<string>;
  url?: string;
  refs: number;
  managed: boolean;
};

export type AttachmentUrlPool = {
  resolve: (value: string) => Promise<string>;
  acquire: (value: string) => Promise<string>;
  releaseValue: (value: string) => void;
  release: () => void;
};

/**
 * Deduplicated, reference-counted Blob URL pool scoped to a single editor mount.
 * Prevents duplicate decryptions/URLs on block updates and revokes URLs when blocks
 * unmount or when the editor unmounts / switches pages.
 */
export function createAttachmentUrlPool(deps: {
  resolveUrl: (value: string) => Promise<string>;
  releaseUrl: (url: string) => void;
}): AttachmentUrlPool {
  const { resolveUrl, releaseUrl } = deps;
  const entries = new Map<string, PoolEntry>();
  let generation = 0;

  const startResolve = (value: string, managed: boolean): PoolEntry => {
    const epoch = generation;
    const entry: PoolEntry = {
      promise: Promise.resolve(""),
      refs: managed ? 1 : 0,
      managed,
    };
    entry.promise = resolveUrl(value).then(
      (url) => {
        const stillRegistered = entries.get(value) === entry;
        if (epoch !== generation || !stillRegistered) {
          releaseUrl(url);
          return url;
        }
        entry.url = url;
        return url;
      },
      (error: unknown) => {
        if (entries.get(value) === entry) entries.delete(value);
        throw error;
      },
    );
    entries.set(value, entry);
    return entry;
  };

  const resolve = async (value: string): Promise<string> => {
    if (value === "") return "";
    const existing = entries.get(value);
    if (existing) {
      existing.managed = false;
      return existing.promise;
    }
    return startResolve(value, false).promise;
  };

  const acquire = async (value: string): Promise<string> => {
    if (value === "") return "";
    const existing = entries.get(value);
    if (existing) {
      if (existing.managed) existing.refs += 1;
      return existing.promise;
    }
    return startResolve(value, true).promise;
  };

  const releaseValue = (value: string): void => {
    const existing = entries.get(value);
    if (!existing || !existing.managed) return;
    existing.refs -= 1;
    if (existing.refs > 0) return;
    entries.delete(value);
    if (existing.url) {
      releaseUrl(existing.url);
      existing.url = undefined;
    }
  };

  const release = (): void => {
    generation += 1;
    for (const entry of entries.values()) {
      if (entry.url) releaseUrl(entry.url);
    }
    entries.clear();
  };

  return { resolve, acquire, releaseValue, release };
}

const editorUrlPools = new WeakMap<object, AttachmentUrlPool>();

export function registerEditorUrlPool(editor: object, pool: AttachmentUrlPool): () => void {
  editorUrlPools.set(editor, pool);
  return () => {
    if (editorUrlPools.get(editor) === pool) editorUrlPools.delete(editor);
  };
}

export function getEditorUrlPool(editor: object): AttachmentUrlPool | undefined {
  return editorUrlPools.get(editor);
}

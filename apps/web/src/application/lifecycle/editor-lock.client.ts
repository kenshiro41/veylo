import { type VaultRuntime } from "@/application/vault-state.client";

export const EDITOR_LOCK_NAME = "veylo-editor";
export const EDITOR_LOCK_WAIT_MS = 400;
export const EDITOR_LOCK_CONFLICT_MESSAGE =
  "別のタブ・ウィンドウやPWAなどで保管庫が開いている可能性があるため解除できません。開いている別画面があればロックまたは閉じて再試行してください。見当たらない場合はブラウザを再起動してください";

export type EditorLockState =
  | { status: "idle" }
  | {
      status: "acquiring";
      token: symbol;
      epoch: number;
      abort: AbortController;
      promise: Promise<void>;
      released: Promise<void>;
    }
  | {
      status: "held";
      token: symbol;
      epoch: number;
      release: () => void;
      released: Promise<void>;
    }
  | {
      status: "releasing";
      token: symbol;
      released: Promise<void>;
    };

const isAbortError = (error: unknown): boolean =>
  error instanceof DOMException && error.name === "AbortError";

const clearEditorLockEntry = (runtime: VaultRuntime, token: symbol): void => {
  if (runtime.editorLock.status !== "idle" && runtime.editorLock.token === token) {
    runtime.editorLock = { status: "idle" };
  }
};

const requestEditorLock = (
  runtime: VaultRuntime,
  locks: LockManager,
  epoch: number,
  waitMs: number,
): Promise<void> => {
  const token = Symbol(EDITOR_LOCK_NAME);
  const abort = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    abort.abort();
  }, waitMs);

  let resolveReleased!: () => void;
  const released = new Promise<void>((resolve) => {
    resolveReleased = resolve;
  });

  const promise = new Promise<void>((resolveAcquire, rejectAcquire) => {
    const failLocked = () => rejectAcquire(new Error("保管庫はロックされています"));
    const failConflict = () => rejectAcquire(new Error(EDITOR_LOCK_CONFLICT_MESSAGE));

    locks
      .request(EDITOR_LOCK_NAME, { signal: abort.signal }, async (lock) => {
        clearTimeout(timer);
        if (abort.signal.aborted || epoch !== runtime.lockGeneration || !lock) {
          if (timedOut && epoch === runtime.lockGeneration) failConflict();
          else failLocked();
          return;
        }
        await new Promise<void>((release) => {
          runtime.editorLock = {
            status: "held",
            token,
            epoch,
            release,
            released,
          };
          resolveAcquire();
        });
      })
      .catch((error: unknown) => {
        clearTimeout(timer);
        if (isAbortError(error)) {
          if (timedOut && epoch === runtime.lockGeneration) failConflict();
          else failLocked();
          return;
        }
        rejectAcquire(error);
      })
      .finally(() => {
        clearTimeout(timer);
        clearEditorLockEntry(runtime, token);
        resolveReleased();
      });
  });

  if (runtime.editorLock.status === "idle") {
    runtime.editorLock = {
      status: "acquiring",
      token,
      epoch,
      abort,
      promise,
      released,
    };
  }

  return promise;
};

export const acquireEditorLock = async (
  runtime: VaultRuntime,
  epoch: number,
  assertNotLocked: (epoch: number) => void,
  waitMs = EDITOR_LOCK_WAIT_MS,
): Promise<void> => {
  const browser: Partial<Pick<Navigator, "locks">> = navigator;
  const locks = browser.locks;
  for (;;) {
    assertNotLocked(epoch);
    if (runtime.locking) {
      await runtime.locking.catch(() => {});
      assertNotLocked(epoch);
      continue;
    }
    if (!locks) return;
    const current = runtime.editorLock;
    if (current.status === "held") {
      if (current.epoch === epoch) return;
      await releaseEditorLock(runtime);
      continue;
    }
    if (current.status === "acquiring") {
      if (current.epoch === epoch) {
        await current.promise;
        assertNotLocked(epoch);
        continue;
      }
      await releaseEditorLock(runtime);
      continue;
    }
    if (current.status === "releasing") {
      await current.released;
      continue;
    }
    await requestEditorLock(runtime, locks, epoch, waitMs);
    return;
  }
};

export const releaseEditorLock = (runtime: VaultRuntime, expectedEpoch?: number): Promise<void> => {
  const current = runtime.editorLock;
  if (current.status === "idle") return Promise.resolve();
  if (current.status === "releasing") return current.released;
  if (expectedEpoch !== undefined && current.epoch !== expectedEpoch) {
    return Promise.resolve();
  }
  runtime.editorLock = {
    status: "releasing",
    token: current.token,
    released: current.released,
  };
  if (current.status === "acquiring") {
    current.abort.abort();
  } else {
    current.release();
  }
  return current.released;
};

export const transferEditorLock = (runtime: VaultRuntime, nextEpoch: number): void => {
  if (runtime.editorLock.status === "held") {
    runtime.editorLock = {
      ...runtime.editorLock,
      epoch: nextEpoch,
    };
  }
};

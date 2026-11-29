import { type VaultRuntime } from "@/application/vault-state.client";

const EDITOR_LOCK_NAME = "veylo-editor";
const EDITOR_LOCK_WAIT_MS = 250;

export const EDITOR_LOCK_HELD_MESSAGE =
  "別のタブ・ウィンドウまたはアプリ画面で保管庫のロックが保持されているため解除できません。開いている他のVeylo画面をロックまたは閉じてから再試行してください。該当する画面が見当たらない場合は、ブラウザを再起動してから再度お試しください。";

export interface EditorLockLease {
  owner: symbol;
  acquired: boolean;
}

interface LockAttempt {
  epoch: number;
  owner: symbol;
  abort: AbortController;
  released: Promise<void>;
  resolveReady: () => void;
  rejectReady: (reason: unknown) => void;
}

export class EditorLockManager {
  constructor(
    private runtime: VaultRuntime,
    private assertNotLocked: (epoch: number) => void,
  ) {}

  private holdLock(attempt: LockAttempt) {
    return new Promise<void>((release) => {
      if (attempt.epoch !== this.runtime.lockGeneration || attempt.abort.signal.aborted) {
        attempt.rejectReady(new Error("保管庫はロックされています"));
        release();
        return;
      }
      this.runtime.editorLock = {
        status: "held",
        epoch: attempt.epoch,
        owner: attempt.owner,
        release,
        released: attempt.released,
      };
      attempt.resolveReady();
    });
  }

  private waitForAvailableLock(locks: LockManager, attempt: LockAttempt) {
    const waitController = new AbortController();
    const onParentAbort = () => waitController.abort(attempt.abort.signal.reason);
    if (attempt.abort.signal.aborted) waitController.abort(attempt.abort.signal.reason);
    else attempt.abort.signal.addEventListener("abort", onParentAbort, { once: true });
    const timer = setTimeout(() => {
      waitController.abort(new Error(EDITOR_LOCK_HELD_MESSAGE));
    }, EDITOR_LOCK_WAIT_MS);
    return locks
      .request(EDITOR_LOCK_NAME, { signal: waitController.signal }, async () => {
        clearTimeout(timer);
        await this.holdLock(attempt);
      })
      .catch((error: unknown) => {
        if (attempt.abort.signal.aborted || attempt.epoch !== this.runtime.lockGeneration) {
          attempt.rejectReady(new Error("保管庫はロックされています"));
          return;
        }
        if (waitController.signal.aborted) {
          attempt.rejectReady(new Error(EDITOR_LOCK_HELD_MESSAGE));
          return;
        }
        attempt.rejectReady(error);
      })
      .finally(() => {
        clearTimeout(timer);
        attempt.abort.signal.removeEventListener("abort", onParentAbort);
      });
  }

  private requestLock(locks: LockManager, epoch: number, owner: symbol, abort: AbortController) {
    let resolveReady!: () => void;
    let rejectReady!: (reason: unknown) => void;
    const ready = new Promise<void>((resolve, reject) => {
      resolveReady = resolve;
      rejectReady = reject;
    });
    let released!: Promise<void>;
    released = locks
      .request(EDITOR_LOCK_NAME, { ifAvailable: true }, async (lock) => {
        const attempt: LockAttempt = {
          epoch,
          owner,
          abort,
          released,
          resolveReady,
          rejectReady,
        };
        if (epoch !== this.runtime.lockGeneration || abort.signal.aborted) {
          rejectReady(new Error("保管庫はロックされています"));
          return;
        }
        if (lock) {
          await this.holdLock(attempt);
          return;
        }
        await this.waitForAvailableLock(locks, attempt);
      })
      .catch((error: unknown) => {
        rejectReady(error);
      })
      .finally(() => {
        if (
          this.runtime.editorLock.status !== "idle" &&
          this.runtime.editorLock.released === released
        ) {
          this.runtime.editorLock = { status: "idle" };
        }
      });
    ready.catch(() => {});
    return { ready, released };
  }

  acquire = async (epoch = this.runtime.lockGeneration): Promise<EditorLockLease | null> => {
    this.assertNotLocked(epoch);
    const browser: Partial<Pick<Navigator, "locks">> = navigator;
    const locks = browser.locks;
    if (!locks) return null;
    for (;;) {
      if (this.runtime.locking) {
        await this.runtime.locking.catch(() => {});
        continue;
      }
      this.assertNotLocked(epoch);
      const current = this.runtime.editorLock;
      if (current.status === "held") {
        if (current.epoch === epoch) return { owner: current.owner, acquired: false };
        throw new Error("保管庫はロックされています");
      }
      if (current.status === "releasing") {
        await current.released;
        continue;
      }
      if (current.status === "acquiring") {
        if (current.epoch === epoch) {
          await current.ready;
          continue;
        }
        await current.released;
        continue;
      }
      const owner = Symbol(EDITOR_LOCK_NAME);
      const abort = new AbortController();
      const { ready, released } = this.requestLock(locks, epoch, owner, abort);
      this.runtime.editorLock = { status: "acquiring", epoch, owner, abort, ready, released };
      await ready;
      return { owner, acquired: true };
    }
  };

  holdsOwner = (lease: EditorLockLease | null): boolean => {
    const browser: Partial<Pick<Navigator, "locks">> = navigator;
    if (!browser.locks) return true;
    return Boolean(
      lease &&
      this.runtime.editorLock.status === "held" &&
      this.runtime.editorLock.owner === lease.owner,
    );
  };

  retain = (epoch: number) => {
    if (this.runtime.editorLock.status === "held") {
      this.runtime.editorLock = { ...this.runtime.editorLock, epoch };
    }
  };

  release = (owner?: symbol): Promise<void> => {
    const current = this.runtime.editorLock;
    if (current.status === "idle") return Promise.resolve();
    if (current.status === "releasing") {
      return owner ? Promise.resolve() : current.released;
    }
    if (owner && current.owner !== owner) return Promise.resolve();
    this.runtime.editorLock = { status: "releasing", released: current.released };
    if (current.status === "acquiring") current.abort.abort();
    else current.release();
    return current.released;
  };
}

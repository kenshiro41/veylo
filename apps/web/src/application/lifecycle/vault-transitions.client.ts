import {
  type EditorLockLease,
  EditorLockManager,
} from "@/application/lifecycle/editor-lock.client";
import {
  type LifecycleTransition,
  type TransitionKeyGuard,
  type VaultRuntime,
  useVault,
} from "@/application/vault-state.client";
export class VaultTransitions {
  private editorLock: EditorLockManager;
  constructor(private runtime: VaultRuntime) {
    this.editorLock = new EditorLockManager(runtime, this.assertNotLocked);
  }
  assertNotLocked = (epoch: number) => {
    if (epoch !== this.runtime.lockGeneration) throw new Error("保管庫はロックされています");
  };
  isOpenGeneration = (epoch: number) =>
    epoch === this.runtime.generation && useVault.getState().phase === "open";
  assertOpenGeneration = (epoch: number) => {
    if (!this.isOpenGeneration(epoch)) throw new Error("保管庫はロックされています");
  };
  private trackLocking = (task: Promise<void>): Promise<void> => {
    const tracked = task.finally(() => {
      if (this.runtime.locking === tracked) this.runtime.locking = undefined;
    });
    this.runtime.locking = tracked;
    return tracked;
  };
  runLifecycleTransition = async <T>(
    epoch: number,
    work: (t: { advanceEpoch: (next: number) => void; signal: AbortSignal }) => Promise<T>,
    keyGuard?: TransitionKeyGuard,
  ): Promise<T> => {
    while (
      this.runtime.locking ||
      this.runtime.hasPendingWrites ||
      this.runtime.transition?.epoch === epoch
    ) {
      if (this.runtime.locking) await this.runtime.locking.catch(() => {});
      else if (this.runtime.hasPendingWrites) await this.runtime.drainStorageWork();
      else await this.runtime.transition?.done.catch(() => {});
    }
    this.assertNotLocked(epoch);
    const abort = new AbortController();
    const tracker: LifecycleTransition = { epoch, keyGuard, done: Promise.resolve(), abort };
    const task = work({
      advanceEpoch: (next) => {
        tracker.epoch = next;
      },
      signal: abort.signal,
    });
    tracker.done = (async () => {
      try {
        await task;
      } catch {}
    })();
    this.runtime.transition = tracker;
    try {
      return await task;
    } finally {
      if (this.runtime.transition === tracker) this.runtime.transition = undefined;
    }
  };
  runTeardown = (work: () => Promise<void> | void): Promise<void> => {
    if (this.runtime.transition && this.runtime.transition.epoch !== this.runtime.lockGeneration) {
      this.runtime.transition.abort.abort();
    }
    const prior = this.runtime.locking;
    if (!prior && !this.runtime.hasPendingWrites) {
      const result = work();
      return result ? this.trackLocking(result) : Promise.resolve();
    }
    const execute = async () => {
      if (this.runtime.hasPendingWrites) await this.runtime.drainStorageWork();
      await work();
    };
    return this.trackLocking(prior ? prior.catch(() => {}).then(execute) : execute());
  };
  acquireEditor = (epoch = this.runtime.lockGeneration) => this.editorLock.acquire(epoch);
  holdsEditorLock = (lease: EditorLockLease | null) => this.editorLock.holdsOwner(lease);
  retainEditor = (epoch: number) => this.editorLock.retain(epoch);
  releaseEditor = (owner?: symbol) => this.editorLock.release(owner);
}

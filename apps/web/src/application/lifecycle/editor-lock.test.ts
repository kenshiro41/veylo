import { afterEach, expect, it } from "vite-plus/test";
import {
  EDITOR_LOCK_CONFLICT_MESSAGE,
  EDITOR_LOCK_NAME,
  acquireEditorLock,
  releaseEditorLock,
  transferEditorLock,
} from "@/application/lifecycle/editor-lock.client";
import { VaultRuntime } from "@/application/vault-state.client";

const runtimes: VaultRuntime[] = [];

const createRuntime = () => {
  const runtime = new VaultRuntime();
  runtimes.push(runtime);
  return runtime;
};

const assertNotLocked = (runtime: VaultRuntime) => (epoch: number) => {
  if (epoch !== runtime.lockGeneration) throw new Error("保管庫はロックされています");
};

const isEditorLockFree = async () =>
  navigator.locks.request(EDITOR_LOCK_NAME, { ifAvailable: true }, (lock) => lock !== null);

const holdExternalEditorLock = async () => {
  let releaseExternal!: () => void;
  let acquiredExternal!: () => void;
  const acquired = new Promise<void>((resolve) => {
    acquiredExternal = resolve;
  });
  const done = navigator.locks.request(EDITOR_LOCK_NAME, async () => {
    acquiredExternal();
    await new Promise<void>((resolve) => {
      releaseExternal = resolve;
    });
  });
  await acquired;
  return {
    release: async () => {
      releaseExternal();
      await done;
    },
  };
};

afterEach(async () => {
  while (runtimes.length) {
    const runtime = runtimes.pop();
    if (runtime) await releaseEditorLock(runtime);
  }
  expect(await isEditorLockFree()).toBe(true);
});

it("acquires, releases, and immediately reacquires the editor lock in a single tab", async () => {
  const runtime = createRuntime();
  const check = assertNotLocked(runtime);

  await acquireEditorLock(runtime, runtime.lockGeneration, check, 80);
  expect(runtime.editorLock.status).toBe("held");
  expect(await isEditorLockFree()).toBe(false);

  await releaseEditorLock(runtime);
  expect(runtime.editorLock.status).toBe("idle");
  expect(await isEditorLockFree()).toBe(true);

  await acquireEditorLock(runtime, runtime.lockGeneration, check, 80);
  expect(runtime.editorLock.status).toBe("held");
  expect(await isEditorLockFree()).toBe(false);
});

it("joins concurrent acquireEditorLock calls for the same generation without deadlocking or false conflict", async () => {
  const runtime = createRuntime();
  const check = assertNotLocked(runtime);

  await Promise.all([
    acquireEditorLock(runtime, runtime.lockGeneration, check, 80),
    acquireEditorLock(runtime, runtime.lockGeneration, check, 80),
    acquireEditorLock(runtime, runtime.lockGeneration, check, 80),
  ]);

  expect(runtime.editorLock.status).toBe("held");
  expect(await isEditorLockFree()).toBe(false);
});

it("waits briefly for a releasing peer context and succeeds once it releases", async () => {
  const runtime = createRuntime();
  const check = assertNotLocked(runtime);
  const external = await holdExternalEditorLock();

  const acquiring = acquireEditorLock(runtime, runtime.lockGeneration, check, 300);
  const delayedRelease = new Promise<void>((resolve) => {
    setTimeout(() => {
      resolve();
    }, 40);
  }).then(() => external.release());

  await Promise.all([acquiring, delayedRelease]);
  expect(runtime.editorLock.status).toBe("held");
  expect(await isEditorLockFree()).toBe(false);
});

it("protects an active external holder, reports a non-assumptions conflict message, and recovers after release", async () => {
  const runtime = createRuntime();
  const check = assertNotLocked(runtime);
  const external = await holdExternalEditorLock();

  try {
    await expect(acquireEditorLock(runtime, runtime.lockGeneration, check, 60)).rejects.toThrow(
      EDITOR_LOCK_CONFLICT_MESSAGE,
    );
    expect(runtime.editorLock.status).toBe("idle");
    // The external holder must still exclusively hold the lock (no steal).
    expect(await isEditorLockFree()).toBe(false);
  } finally {
    await external.release();
  }

  // Once the external holder terminates/releases, retrying succeeds cleanly.
  await acquireEditorLock(runtime, runtime.lockGeneration, check, 80);
  expect(runtime.editorLock.status).toBe("held");
});

it("prevents an outdated generation from releasing a newer generation's editor lock", async () => {
  const runtime = createRuntime();
  const check = assertNotLocked(runtime);

  const oldEpoch = runtime.lockGeneration;
  await acquireEditorLock(runtime, oldEpoch, check, 80);
  const nextEpoch = ++runtime.lockGeneration;
  transferEditorLock(runtime, nextEpoch);

  await releaseEditorLock(runtime, oldEpoch);
  expect(runtime.editorLock.status).toBe("held");
  expect(await isEditorLockFree()).toBe(false);

  await releaseEditorLock(runtime, nextEpoch);
  expect(runtime.editorLock.status).toBe("idle");
  expect(await isEditorLockFree()).toBe(true);
});

it("aborts a pending acquisition immediately when locked or released", async () => {
  const runtime = createRuntime();
  const check = assertNotLocked(runtime);
  const external = await holdExternalEditorLock();

  try {
    const epoch = runtime.lockGeneration;
    const acquiring = acquireEditorLock(runtime, epoch, check, 500);
    await expect.poll(() => runtime.editorLock.status).toBe("acquiring");
    runtime.lockGeneration++;
    await releaseEditorLock(runtime);
    await expect(acquiring).rejects.toThrow("保管庫はロックされています");
    expect(runtime.editorLock.status).toBe("idle");
  } finally {
    await external.release();
  }
});

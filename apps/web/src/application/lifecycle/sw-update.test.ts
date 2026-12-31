import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vite-plus/test";
import {
  applyAppUpdate,
  checkForAppUpdate,
  startServiceWorkerUpdates,
  useAppUpdate,
} from "@/application/lifecycle/sw-update.client";

type MockListener = (event: Event) => void;

class MockEventTarget {
  private listeners = new Map<string, Set<MockListener>>();

  addEventListener(type: string, listener: MockListener) {
    const set = this.listeners.get(type) ?? new Set<MockListener>();
    set.add(listener);
    this.listeners.set(type, set);
  }

  removeEventListener(type: string, listener: MockListener) {
    this.listeners.get(type)?.delete(listener);
  }

  dispatch(type: string, event: Event) {
    const current = this.listeners.get(type);
    if (!current) return;
    for (const listener of current) listener(event);
  }
}

function readMessageType(data: unknown): string | undefined {
  return typeof data === "object" &&
    data !== null &&
    "type" in data &&
    typeof data.type === "string"
    ? data.type
    : undefined;
}

class MockWorker extends MockEventTarget {
  state: ServiceWorkerState;
  posted: unknown[] = [];
  onActivate?: (expectedGeneration: unknown) => void;

  constructor(
    public generation: string | null,
    initialState: ServiceWorkerState = "installing",
  ) {
    super();
    this.state = initialState;
  }

  postMessage(data: unknown, transfer?: Transferable[]) {
    this.posted.push(data);
    const maybePort = transfer?.[0];
    const port = maybePort instanceof MessagePort ? maybePort : undefined;
    const type = readMessageType(data);
    if (type === "VEYLO_SW_GET_INFO" && port) {
      port.postMessage({
        type: "VEYLO_SW_INFO",
        generation: this.generation,
        cacheName: this.generation ? `veylo-shell-${this.generation}` : null,
      });
    } else if (type === "VEYLO_SW_ACTIVATE" && typeof data === "object" && data !== null) {
      const expected = "expectedGeneration" in data ? data.expectedGeneration : undefined;
      this.onActivate?.(expected);
    }
  }

  setState(next: ServiceWorkerState) {
    this.state = next;
    this.dispatch("statechange", new Event("statechange"));
  }
}

class MockRegistration extends MockEventTarget {
  installing: MockWorker | null = null;
  waiting: MockWorker | null = null;
  active: MockWorker | null = null;
  update = vi.fn(async () => {});
}

class MockSwContainer extends MockEventTarget {
  controller: MockWorker | null = null;
  registration: MockRegistration;
  register = vi.fn(async () => this.registration);

  constructor(reg: MockRegistration, controller: MockWorker | null) {
    super();
    this.registration = reg;
    this.controller = controller;
  }

  switchController(next: MockWorker) {
    this.controller = next;
    this.dispatch("controllerchange", new Event("controllerchange"));
  }
}

function createVaultMock(initial: { phase: string; unsaved: number; saveFailed: boolean }) {
  const state = { ...initial };
  const listeners = new Set<() => void>();
  return {
    state,
    getState: () => ({ ...state }),
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    patch(next: Partial<typeof state>) {
      Object.assign(state, next);
      for (const listener of listeners) listener();
    },
  };
}

function createStorageMock() {
  return {
    dirtyPages: new Map<string, number>(),
    hasPendingWrites: false,
    editSequence: 0,
    drainStorageWork: vi.fn(async () => {}),
  };
}

const gen1 = "1111111111111111";
const gen2 = "2222222222222222";
const gen3 = "3333333333333333";

let stop: (() => void) | undefined;

beforeEach(() => {
  useAppUpdate.reset();
});

afterEach(() => {
  stop?.();
  stop = undefined;
  useAppUpdate.reset();
  vi.useRealTimers();
});

it("surfaces waiting worker as available without skipping waiting or reloading", async () => {
  const current = new MockWorker(gen1, "activated");
  const waiting = new MockWorker(gen2, "installed");
  const reg = new MockRegistration();
  reg.active = current;
  reg.waiting = waiting;
  const sw = new MockSwContainer(reg, current);
  const reload = vi.fn();

  stop = startServiceWorkerUpdates({
    serviceWorker: sw,
    getDocumentGeneration: () => gen1,
    reload,
    vault: createVaultMock({ phase: "locked", unsaved: 0, saveFailed: false }),
    storage: createStorageMock(),
  });

  await vi.waitFor(() =>
    expect(useAppUpdate.getState()).toStrictEqual({
      status: "available",
      targetGeneration: gen2,
      controllerSwitched: false,
      dismissed: false,
    }),
  );
  expect(waiting.posted.some((m) => readMessageType(m) === "VEYLO_SW_ACTIVATE")).toBe(false);
  expect(reload).not.toHaveBeenCalled();
});

it("flushes, locks this tab without broadcasting, activates expected generation, and reloads when clean", async () => {
  const current = new MockWorker(gen1, "activated");
  const waiting = new MockWorker(gen2, "installed");
  const reg = new MockRegistration();
  reg.active = current;
  reg.waiting = waiting;
  const sw = new MockSwContainer(reg, current);
  const reload = vi.fn();
  const lockForReload = vi.fn(async () => {});
  const vault = createVaultMock({ phase: "open", unsaved: 0, saveFailed: false });
  const storage = createStorageMock();
  const flushed = vi.fn();
  window.addEventListener("veylo:flush", flushed);
  waiting.onActivate = (expected) => {
    expect(expected).toBe(gen2);
    reg.waiting = null;
    reg.active = waiting;
    sw.switchController(waiting);
  };

  try {
    stop = startServiceWorkerUpdates({
      serviceWorker: sw,
      getDocumentGeneration: () => gen1,
      reload,
      lockForReload,
      vault,
      storage,
    });
    await vi.waitFor(() => expect(useAppUpdate.getState().status).toBe("available"));
    expect(await applyAppUpdate()).toBe(true);
    await vi.waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
    expect(flushed).toHaveBeenCalledTimes(1);
    expect(storage.drainStorageWork).toHaveBeenCalledTimes(1);
    expect(lockForReload).toHaveBeenCalledTimes(1);
  } finally {
    window.removeEventListener("veylo:flush", flushed);
  }
});

it("defers reload when unsaved changes, save failures, or mid-flush re-edits occur and clears once saved", async () => {
  const current = new MockWorker(gen1, "activated");
  const waiting = new MockWorker(gen2, "installed");
  const reg = new MockRegistration();
  reg.active = current;
  reg.waiting = waiting;
  const sw = new MockSwContainer(reg, current);
  const reload = vi.fn();
  const lockForReload = vi.fn(async () => {});
  const vault = createVaultMock({ phase: "open", unsaved: 1, saveFailed: true });
  const storage = createStorageMock();

  stop = startServiceWorkerUpdates({
    serviceWorker: sw,
    getDocumentGeneration: () => gen1,
    reload,
    lockForReload,
    vault,
    storage,
  });
  await vi.waitFor(() => expect(useAppUpdate.getState().status).toBe("available"));
  expect(await applyAppUpdate()).toBe(false);
  expect(useAppUpdate.getState()).toStrictEqual({
    status: "available",
    targetGeneration: gen2,
    controllerSwitched: false,
    dismissed: false,
    deferredReason: "save-failed",
  });
  expect(reload).not.toHaveBeenCalled();
  expect(lockForReload).not.toHaveBeenCalled();

  vault.patch({ unsaved: 0, saveFailed: false });
  expect(useAppUpdate.getState()).toStrictEqual({
    status: "available",
    targetGeneration: gen2,
    controllerSwitched: false,
    dismissed: false,
  });

  // Simulate user editing while storage drain is awaiting IndexedDB.
  storage.drainStorageWork.mockImplementationOnce(async () => {
    storage.editSequence += 1;
  });
  expect(await applyAppUpdate()).toBe(false);
  expect(useAppUpdate.getState()).toStrictEqual({
    status: "available",
    targetGeneration: gen2,
    controllerSwitched: false,
    dismissed: false,
    deferredReason: "unsaved",
  });
  expect(reload).not.toHaveBeenCalled();
});

it("does not reload on another tab's controllerchange and auto-aligns when waiting matches document generation", async () => {
  const current = new MockWorker(gen1, "activated");
  const waitingMatching = new MockWorker(gen2, "installed");
  const reg = new MockRegistration();
  reg.active = current;
  reg.waiting = waitingMatching;
  const sw = new MockSwContainer(reg, current);
  const reload = vi.fn();
  waitingMatching.onActivate = (expected) => {
    expect(expected).toBe(gen2);
    sw.switchController(waitingMatching);
  };

  stop = startServiceWorkerUpdates({
    serviceWorker: sw,
    getDocumentGeneration: () => gen2,
    reload,
    vault: createVaultMock({ phase: "locked", unsaved: 0, saveFailed: false }),
    storage: createStorageMock(),
  });
  await vi.waitFor(() => expect(sw.controller).toBe(waitingMatching));
  expect(reload).not.toHaveBeenCalled();
  expect(useAppUpdate.getState()).toStrictEqual({ status: "idle" });

  // External tab activates gen3 while this tab is still on gen2.
  const external = new MockWorker(gen3, "activated");
  sw.switchController(external);
  await vi.waitFor(() =>
    expect(useAppUpdate.getState()).toStrictEqual({
      status: "available",
      targetGeneration: gen3,
      controllerSwitched: true,
      dismissed: false,
    }),
  );
  expect(reload).not.toHaveBeenCalled();
});

it("reports install failures online and tracks consecutive updates without false failures", async () => {
  const current = new MockWorker(gen1, "activated");
  const failedWorker = new MockWorker(gen2, "installing");
  const reg = new MockRegistration();
  reg.active = current;
  reg.installing = failedWorker;
  const sw = new MockSwContainer(reg, current);
  const reportError = vi.fn();

  stop = startServiceWorkerUpdates({
    serviceWorker: sw,
    getDocumentGeneration: () => gen1,
    isOnline: () => true,
    reportError,
    vault: createVaultMock({ phase: "locked", unsaved: 0, saveFailed: false }),
    storage: createStorageMock(),
  });
  await vi.waitFor(() => expect(sw.register).toHaveBeenCalledTimes(1));
  reg.installing = null;
  failedWorker.setState("redundant");
  await vi.waitFor(() =>
    expect(useAppUpdate.getState()).toStrictEqual({ status: "failed", dismissed: false }),
  );
  expect(reportError).toHaveBeenCalledWith(
    expect.any(Error),
    expect.objectContaining({
      category: "service_worker",
      operation: "sw_update",
      errorCode: "SW_UPDATE_FAILED",
    }),
  );

  // Consecutive update supersedes waiting gen2 with gen3.
  reportError.mockClear();
  const waitingGen2 = new MockWorker(gen2, "installing");
  reg.installing = waitingGen2;
  reg.dispatch("updatefound", new Event("updatefound"));
  reg.installing = null;
  reg.waiting = waitingGen2;
  waitingGen2.setState("installed");
  await vi.waitFor(() =>
    expect(useAppUpdate.getState()).toStrictEqual({
      status: "available",
      targetGeneration: gen2,
      controllerSwitched: false,
      dismissed: false,
    }),
  );

  const waitingGen3 = new MockWorker(gen3, "installing");
  reg.waiting = null;
  reg.installing = waitingGen3;
  waitingGen2.setState("redundant");
  reg.dispatch("updatefound", new Event("updatefound"));
  reg.installing = null;
  reg.waiting = waitingGen3;
  waitingGen3.setState("installed");
  await vi.waitFor(() =>
    expect(useAppUpdate.getState()).toStrictEqual({
      status: "available",
      targetGeneration: gen3,
      controllerSwitched: false,
      dismissed: false,
    }),
  );
  expect(reportError).not.toHaveBeenCalled();
});

it("handles activation timeout safely and cancels reload if user edits before controllerchange", async () => {
  const current = new MockWorker(gen1, "activated");
  const waiting = new MockWorker(gen2, "installed");
  const reg = new MockRegistration();
  reg.active = current;
  reg.waiting = waiting;
  const sw = new MockSwContainer(reg, current);
  const reload = vi.fn();
  const reportError = vi.fn();
  const storage = createStorageMock();

  stop = startServiceWorkerUpdates({
    serviceWorker: sw,
    getDocumentGeneration: () => gen1,
    reload,
    reportError,
    activationTimeoutMs: 80,
    vault: createVaultMock({ phase: "open", unsaved: 0, saveFailed: false }),
    storage,
  });
  await vi.waitFor(() => expect(useAppUpdate.getState().status).toBe("available"));
  await applyAppUpdate();
  await vi.waitFor(() =>
    expect(useAppUpdate.getState()).toStrictEqual({ status: "failed", dismissed: false }),
  );
  expect(reportError).toHaveBeenCalledTimes(1);
  expect(reload).not.toHaveBeenCalled();

  // Re-test re-edit arriving after VEYLO_SW_ACTIVATE before controllerchange fires.
  waiting.setState("installed");
  reg.waiting = waiting;
  useAppUpdate.setState({
    status: "available",
    targetGeneration: gen2,
    controllerSwitched: false,
    dismissed: false,
  });
  waiting.onActivate = () => {
    storage.editSequence += 1;
    sw.switchController(waiting);
  };
  await applyAppUpdate();
  await vi.waitFor(() =>
    expect(useAppUpdate.getState()).toStrictEqual({
      status: "available",
      targetGeneration: gen2,
      controllerSwitched: true,
      dismissed: false,
      deferredReason: "unsaved",
    }),
  );
  expect(reload).not.toHaveBeenCalled();
});

function stubUndefinedServiceWorker() {
  const original = Object.getOwnPropertyDescriptor(Navigator.prototype, "serviceWorker");
  const ownOriginal = Object.getOwnPropertyDescriptor(navigator, "serviceWorker");
  Object.defineProperty(navigator, "serviceWorker", {
    configurable: true,
    value: undefined,
  });
  return () => {
    if (ownOriginal) {
      Object.defineProperty(navigator, "serviceWorker", ownOriginal);
    } else if (original) {
      Reflect.deleteProperty(navigator, "serviceWorker");
    }
  };
}

it("safely ignores an undefined navigator.serviceWorker property (e.g., blocked service workers)", () => {
  onTestFinished(stubUndefinedServiceWorker());
  const reportError = vi.fn();
  const onRegisterError = vi.fn();
  expect("serviceWorker" in navigator).toBe(true);
  stop = startServiceWorkerUpdates({ reportError, onRegisterError });
  expect(reportError).not.toHaveBeenCalled();
  expect(onRegisterError).not.toHaveBeenCalled();
  expect(useAppUpdate.getState()).toStrictEqual({ status: "idle" });
});

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function withDocumentHidden(hidden: boolean, run: () => void) {
  const original = Object.getOwnPropertyDescriptor(Document.prototype, "hidden");
  const ownOriginal = Object.getOwnPropertyDescriptor(document, "hidden");
  Object.defineProperty(document, "hidden", { configurable: true, value: hidden });
  try {
    run();
  } finally {
    if (ownOriginal) {
      Object.defineProperty(document, "hidden", ownOriginal);
    } else if (original) {
      Reflect.deleteProperty(document, "hidden");
    }
  }
}

it("safely ignores register() resolving to undefined without reporting an error", async () => {
  const reportError = vi.fn();
  const onRegisterError = vi.fn();
  stop = startServiceWorkerUpdates({
    serviceWorker: {
      register: vi.fn(async () => undefined),
    },
    reportError,
    onRegisterError,
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(reportError).not.toHaveBeenCalled();
  expect(onRegisterError).not.toHaveBeenCalled();
  expect(useAppUpdate.getState()).toStrictEqual({ status: "idle" });
});

it.for([
  { trigger: "online", dispatch: () => window.dispatchEvent(new Event("online")) },
  {
    trigger: "visibilitychange",
    dispatch: () =>
      withDocumentHidden(false, () => {
        document.dispatchEvent(new Event("visibilitychange"));
      }),
  },
  {
    trigger: "vite:preloadError",
    dispatch: () => window.dispatchEvent(new Event("vite:preloadError")),
  },
])(
  "retries initial registration failure on $trigger and resumes normal update monitoring without reloading or locking",
  async ({ dispatch }) => {
    const current = new MockWorker(gen1, "activated");
    const reg = new MockRegistration();
    reg.active = current;
    const sw = new MockSwContainer(reg, current);
    sw.register
      .mockRejectedValueOnce(new TypeError("Transient network error"))
      .mockResolvedValue(reg);
    let currentTime = 1_000;
    const reload = vi.fn();
    const lockForReload = vi.fn(async () => {});
    const onRegisterError = vi.fn();
    const reportError = vi.fn();
    const vault = createVaultMock({ phase: "open", unsaved: 1, saveFailed: false });

    stop = startServiceWorkerUpdates({
      serviceWorker: sw,
      getDocumentGeneration: () => gen1,
      isOnline: () => true,
      now: () => currentTime,
      updateThrottleMs: 60_000,
      reload,
      lockForReload,
      onRegisterError,
      reportError,
      vault,
      storage: createStorageMock(),
    });

    await vi.waitFor(() => expect(onRegisterError).toHaveBeenCalledTimes(1));
    expect(reportError).toHaveBeenCalledWith(
      expect.any(TypeError),
      expect.objectContaining({
        category: "service_worker",
        operation: "sw_register",
        errorCode: "SW_REGISTER_FAILED",
      }),
    );
    expect(sw.register).toHaveBeenCalledTimes(1);
    expect(useAppUpdate.getState()).toStrictEqual({ status: "idle" });

    dispatch();

    await vi.waitFor(() => expect(sw.register).toHaveBeenCalledTimes(2));
    expect(onRegisterError).toHaveBeenCalledTimes(1);
    expect(reload).not.toHaveBeenCalled();
    expect(lockForReload).not.toHaveBeenCalled();
    expect(vault.getState()).toStrictEqual({ phase: "open", unsaved: 1, saveFailed: false });

    // Once registered, recovery events trigger update() instead of re-registering.
    currentTime += 60_000;
    withDocumentHidden(false, () => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await vi.waitFor(() => expect(reg.update).toHaveBeenCalledTimes(1));
    expect(sw.register).toHaveBeenCalledTimes(2);

    // Updatefound tracking is attached to the recovered registration.
    const nextWorker = new MockWorker(gen2, "installing");
    reg.installing = nextWorker;
    reg.dispatch("updatefound", new Event("updatefound"));
    reg.installing = null;
    reg.waiting = nextWorker;
    nextWorker.setState("installed");
    await vi.waitFor(() =>
      expect(useAppUpdate.getState()).toStrictEqual({
        status: "available",
        targetGeneration: gen2,
        controllerSwitched: false,
        dismissed: false,
      }),
    );
    expect(reload).not.toHaveBeenCalled();
    expect(lockForReload).not.toHaveBeenCalled();
  },
);

it("does not duplicate registration while initial registration or retry is in-flight", async () => {
  const current = new MockWorker(gen1, "activated");
  const reg = new MockRegistration();
  reg.active = current;
  const sw = new MockSwContainer(reg, current);
  const first = createDeferred<MockRegistration>();
  const second = createDeferred<MockRegistration>();
  sw.register.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
  const onRegisterError = vi.fn();
  const reportError = vi.fn();

  stop = startServiceWorkerUpdates({
    serviceWorker: sw,
    getDocumentGeneration: () => gen1,
    isOnline: () => true,
    onRegisterError,
    reportError,
    vault: createVaultMock({ phase: "locked", unsaved: 0, saveFailed: false }),
    storage: createStorageMock(),
  });

  expect(sw.register).toHaveBeenCalledTimes(1);
  window.dispatchEvent(new Event("online"));
  withDocumentHidden(false, () => {
    document.dispatchEvent(new Event("visibilitychange"));
  });
  window.dispatchEvent(new Event("vite:preloadError"));
  const duringInitialCheck = checkForAppUpdate();
  expect(sw.register).toHaveBeenCalledTimes(1);

  first.reject(new TypeError("Transient network error"));
  await duringInitialCheck;
  await vi.waitFor(() => expect(onRegisterError).toHaveBeenCalledTimes(1));
  expect(sw.register).toHaveBeenCalledTimes(1);

  // Consecutive recovery events trigger only one retry while it is in-flight.
  window.dispatchEvent(new Event("online"));
  withDocumentHidden(false, () => {
    document.dispatchEvent(new Event("visibilitychange"));
  });
  window.dispatchEvent(new Event("vite:preloadError"));
  const duringRetryCheck = checkForAppUpdate();
  expect(sw.register).toHaveBeenCalledTimes(2);

  second.resolve(reg);
  await duringRetryCheck;
  expect(sw.register).toHaveBeenCalledTimes(2);

  window.dispatchEvent(new Event("online"));
  await vi.waitFor(() => expect(reg.update).toHaveBeenCalledTimes(1));
  expect(sw.register).toHaveBeenCalledTimes(2);
});

it("does not retry registration while offline, hidden, or within visibility throttle window", async () => {
  const current = new MockWorker(gen1, "activated");
  const reg = new MockRegistration();
  reg.active = current;
  const sw = new MockSwContainer(reg, current);
  sw.register
    .mockRejectedValueOnce(new TypeError("Offline failure"))
    .mockRejectedValueOnce(new TypeError("Server unavailable"))
    .mockResolvedValue(reg);
  let online = false;
  let currentTime = 1_000;
  const onRegisterError = vi.fn();
  const reportError = vi.fn();

  stop = startServiceWorkerUpdates({
    serviceWorker: sw,
    getDocumentGeneration: () => gen1,
    isOnline: () => online,
    now: () => currentTime,
    updateThrottleMs: 60_000,
    onRegisterError,
    reportError,
    vault: createVaultMock({ phase: "locked", unsaved: 0, saveFailed: false }),
    storage: createStorageMock(),
  });

  await vi.waitFor(() => expect(onRegisterError).toHaveBeenCalledTimes(1));
  expect(sw.register).toHaveBeenCalledTimes(1);

  // Offline events and manual checks must not retry registration.
  withDocumentHidden(false, () => {
    document.dispatchEvent(new Event("visibilitychange"));
  });
  window.dispatchEvent(new Event("vite:preloadError"));
  window.dispatchEvent(new Event("online"));
  await checkForAppUpdate();
  expect(sw.register).toHaveBeenCalledTimes(1);

  // Hidden visibility changes online must not retry registration.
  online = true;
  withDocumentHidden(true, () => {
    document.dispatchEvent(new Event("visibilitychange"));
  });
  expect(sw.register).toHaveBeenCalledTimes(1);

  // First visible event retries immediately; if it fails, rapid visibility changes are throttled.
  withDocumentHidden(false, () => {
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await vi.waitFor(() => expect(reportError).toHaveBeenCalledTimes(2));
  expect(sw.register).toHaveBeenCalledTimes(2);

  currentTime += 10_000;
  withDocumentHidden(false, () => {
    document.dispatchEvent(new Event("visibilitychange"));
  });
  expect(sw.register).toHaveBeenCalledTimes(2);

  // Once the throttle window elapses, visibilitychange retries and recovers.
  currentTime += 60_000;
  withDocumentHidden(false, () => {
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await vi.waitFor(() => expect(sw.register).toHaveBeenCalledTimes(3));

  window.dispatchEvent(new Event("online"));
  await vi.waitFor(() => expect(reg.update).toHaveBeenCalledTimes(1));
  expect(sw.register).toHaveBeenCalledTimes(3);
});

it("does not retry or attach listeners after monitoring is stopped", async () => {
  const current = new MockWorker(gen1, "activated");
  const reg = new MockRegistration();
  reg.active = current;
  const sw = new MockSwContainer(reg, current);
  sw.register.mockRejectedValueOnce(new TypeError("Transient failure")).mockResolvedValue(reg);
  const onRegisterError = vi.fn();
  const reportError = vi.fn();

  stop = startServiceWorkerUpdates({
    serviceWorker: sw,
    getDocumentGeneration: () => gen1,
    isOnline: () => true,
    onRegisterError,
    reportError,
    vault: createVaultMock({ phase: "locked", unsaved: 0, saveFailed: false }),
    storage: createStorageMock(),
  });
  await vi.waitFor(() => expect(onRegisterError).toHaveBeenCalledTimes(1));

  stop();
  stop = undefined;

  window.dispatchEvent(new Event("online"));
  withDocumentHidden(false, () => {
    document.dispatchEvent(new Event("visibilitychange"));
  });
  window.dispatchEvent(new Event("vite:preloadError"));
  await checkForAppUpdate();
  expect(sw.register).toHaveBeenCalledTimes(1);

  // Stopping while register() is in-flight prevents late registration or error side effects.
  const lateReg = new MockRegistration();
  lateReg.active = current;
  const lateSw = new MockSwContainer(lateReg, current);
  const pendingResolve = createDeferred<MockRegistration>();
  lateSw.register.mockReturnValueOnce(pendingResolve.promise);
  const stopResolving = startServiceWorkerUpdates({
    serviceWorker: lateSw,
    getDocumentGeneration: () => gen1,
    isOnline: () => true,
    vault: createVaultMock({ phase: "locked", unsaved: 0, saveFailed: false }),
    storage: createStorageMock(),
  });
  stopResolving();
  pendingResolve.resolve(lateReg);
  await Promise.resolve();

  const nextWorker = new MockWorker(gen2, "installing");
  lateReg.installing = nextWorker;
  lateReg.dispatch("updatefound", new Event("updatefound"));
  lateReg.installing = null;
  lateReg.waiting = nextWorker;
  nextWorker.setState("installed");
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(useAppUpdate.getState()).toStrictEqual({ status: "idle" });

  const failingSw = new MockSwContainer(new MockRegistration(), current);
  const pendingReject = createDeferred<MockRegistration>();
  failingSw.register.mockReturnValueOnce(pendingReject.promise);
  const lateReportError = vi.fn();
  const lateRegisterError = vi.fn();
  const stopRejecting = startServiceWorkerUpdates({
    serviceWorker: failingSw,
    getDocumentGeneration: () => gen1,
    isOnline: () => true,
    reportError: lateReportError,
    onRegisterError: lateRegisterError,
    vault: createVaultMock({ phase: "locked", unsaved: 0, saveFailed: false }),
    storage: createStorageMock(),
  });
  stopRejecting();
  pendingReject.reject(new TypeError("Late error"));
  await pendingReject.promise.catch(() => {});
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(lateReportError).not.toHaveBeenCalled();
  expect(lateRegisterError).not.toHaveBeenCalled();
});

it("does not repeat register() after register() resolves to undefined", async () => {
  const first = createDeferred<undefined>();
  const register = vi.fn(() => first.promise);
  const reportError = vi.fn();
  const onRegisterError = vi.fn();
  stop = startServiceWorkerUpdates({
    serviceWorker: { register },
    isOnline: () => true,
    reportError,
    onRegisterError,
  });

  expect(register).toHaveBeenCalledTimes(1);
  const settled = checkForAppUpdate();
  first.resolve(undefined);
  await settled;

  window.dispatchEvent(new Event("online"));
  withDocumentHidden(false, () => {
    document.dispatchEvent(new Event("visibilitychange"));
  });
  window.dispatchEvent(new Event("vite:preloadError"));
  await checkForAppUpdate();

  expect(register).toHaveBeenCalledTimes(1);
  expect(reportError).not.toHaveBeenCalled();
  expect(onRegisterError).not.toHaveBeenCalled();
  expect(useAppUpdate.getState()).toStrictEqual({ status: "idle" });
});

it("recovers from failed state on retry when active worker is current or switched, and keeps failed when no active worker exists", async () => {
  const current = new MockWorker(gen1, "activated");
  const failedWorker = new MockWorker(gen2, "installing");
  const reg = new MockRegistration();
  reg.active = current;
  reg.installing = failedWorker;
  const sw = new MockSwContainer(reg, current);
  const reportError = vi.fn();

  stop = startServiceWorkerUpdates({
    serviceWorker: sw,
    getDocumentGeneration: () => gen1,
    isOnline: () => true,
    reportError,
    vault: createVaultMock({ phase: "locked", unsaved: 0, saveFailed: false }),
    storage: createStorageMock(),
  });
  await vi.waitFor(() => expect(sw.register).toHaveBeenCalledTimes(1));

  sw.dispatch(
    "message",
    new MessageEvent("message", {
      data: {
        type: "VEYLO_SW_INSTALL_ERROR",
        generation: gen2,
        reason: "HTML_GENERATION_MISMATCH",
      },
    }),
  );
  reg.installing = null;
  failedWorker.setState("redundant");
  await vi.waitFor(() =>
    expect(useAppUpdate.getState()).toStrictEqual({ status: "failed", dismissed: false }),
  );
  expect(reportError).toHaveBeenCalledWith(
    expect.objectContaining({ message: "SW_INSTALL_REDUNDANT:HTML_GENERATION_MISMATCH" }),
    expect.objectContaining({ errorCode: "SW_UPDATE_FAILED" }),
  );

  // Retry when server no longer has a newer SW and active worker matches document generation -> idle.
  await checkForAppUpdate();
  expect(useAppUpdate.getState()).toStrictEqual({ status: "idle" });

  // Retry when failed and active worker has already moved to a newer generation -> available (reload).
  useAppUpdate.setState({ status: "failed", dismissed: false });
  const switched = new MockWorker(gen2, "activated");
  reg.active = switched;
  sw.controller = switched;
  await checkForAppUpdate();
  expect(useAppUpdate.getState()).toStrictEqual({
    status: "available",
    targetGeneration: gen2,
    controllerSwitched: true,
    dismissed: false,
  });

  // Retry when no active worker exists (initial install still missing) stays failed.
  useAppUpdate.setState({ status: "failed", dismissed: false });
  reg.active = null;
  sw.controller = null;
  await checkForAppUpdate();
  expect(useAppUpdate.getState()).toStrictEqual({ status: "failed", dismissed: false });
});

it("avoids false install failure when worker transitions straight to activating, ignores invalid error reasons, and handles waiting workers after hard reload", async () => {
  const active = new MockWorker(gen1, "activated");
  const waitingMatching = new MockWorker(gen2, "installed");
  const reg = new MockRegistration();
  reg.active = active;
  reg.waiting = waitingMatching;
  // Simulate a hard reload where navigator.serviceWorker.controller is null while reg.active/waiting exist.
  const sw = new MockSwContainer(reg, null);
  const reportError = vi.fn();
  waitingMatching.onActivate = (expected) => {
    expect(expected).toBe(gen2);
    reg.waiting = null;
    reg.active = waitingMatching;
    sw.switchController(waitingMatching);
  };

  stop = startServiceWorkerUpdates({
    serviceWorker: sw,
    getDocumentGeneration: () => gen2,
    isOnline: () => true,
    reportError,
    vault: createVaultMock({ phase: "locked", unsaved: 0, saveFailed: false }),
    storage: createStorageMock(),
  });
  await vi.waitFor(() => expect(sw.controller).toBe(waitingMatching));
  expect(useAppUpdate.getState()).toStrictEqual({ status: "idle" });

  // Worker skips "installed" callback and reaches "activating" before becoming redundant -> not a failure.
  const fastWorker = new MockWorker(gen3, "installing");
  reg.installing = fastWorker;
  reg.dispatch("updatefound", new Event("updatefound"));
  reg.installing = null;
  fastWorker.setState("activating");
  fastWorker.setState("redundant");
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(reportError).not.toHaveBeenCalled();
  expect(useAppUpdate.getState()).toStrictEqual({ status: "idle" });

  // Invalid characters in VEYLO_SW_INSTALL_ERROR reason are ignored and fall back to SW_INSTALL_REDUNDANT.
  const badWorker = new MockWorker(gen3, "installing");
  reg.installing = badWorker;
  reg.dispatch("updatefound", new Event("updatefound"));
  sw.dispatch(
    "message",
    new MessageEvent("message", {
      data: { type: "VEYLO_SW_INSTALL_ERROR", generation: gen3, reason: "secret?token=abc" },
    }),
  );
  reg.installing = null;
  badWorker.setState("redundant");
  await vi.waitFor(() =>
    expect(useAppUpdate.getState()).toStrictEqual({ status: "failed", dismissed: false }),
  );
  expect(reportError).toHaveBeenCalledWith(
    expect.objectContaining({ message: "SW_INSTALL_REDUNDANT" }),
    expect.objectContaining({ errorCode: "SW_UPDATE_FAILED" }),
  );
});

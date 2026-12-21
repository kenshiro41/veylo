import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import {
  applyAppUpdate,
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
    expect(useAppUpdate.getState()).toEqual({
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
    await vi.waitFor(() => expect(reload).toHaveBeenCalledOnce());
    expect(flushed).toHaveBeenCalledOnce();
    expect(storage.drainStorageWork).toHaveBeenCalledOnce();
    expect(lockForReload).toHaveBeenCalledOnce();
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
  expect(useAppUpdate.getState()).toEqual({
    status: "available",
    targetGeneration: gen2,
    controllerSwitched: false,
    dismissed: false,
    deferredReason: "save-failed",
  });
  expect(reload).not.toHaveBeenCalled();
  expect(lockForReload).not.toHaveBeenCalled();

  vault.patch({ unsaved: 0, saveFailed: false });
  expect(useAppUpdate.getState()).toEqual({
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
  expect(useAppUpdate.getState()).toEqual({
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
  expect(useAppUpdate.getState()).toEqual({ status: "idle" });

  // External tab activates gen3 while this tab is still on gen2.
  const external = new MockWorker(gen3, "activated");
  sw.switchController(external);
  await vi.waitFor(() =>
    expect(useAppUpdate.getState()).toEqual({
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
  await vi.waitFor(() => expect(sw.register).toHaveBeenCalledOnce());
  reg.installing = null;
  failedWorker.setState("redundant");
  await vi.waitFor(() =>
    expect(useAppUpdate.getState()).toEqual({ status: "failed", dismissed: false }),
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
    expect(useAppUpdate.getState()).toEqual({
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
    expect(useAppUpdate.getState()).toEqual({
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
    expect(useAppUpdate.getState()).toEqual({ status: "failed", dismissed: false }),
  );
  expect(reportError).toHaveBeenCalledOnce();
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
    expect(useAppUpdate.getState()).toEqual({
      status: "available",
      targetGeneration: gen2,
      controllerSwitched: true,
      dismissed: false,
      deferredReason: "unsaved",
    }),
  );
  expect(reload).not.toHaveBeenCalled();
});

it("safely ignores an undefined navigator.serviceWorker property (e.g., blocked service workers)", () => {
  const original = Object.getOwnPropertyDescriptor(Navigator.prototype, "serviceWorker");
  const ownOriginal = Object.getOwnPropertyDescriptor(navigator, "serviceWorker");
  Object.defineProperty(navigator, "serviceWorker", {
    configurable: true,
    value: undefined,
  });
  const reportError = vi.fn();
  const onRegisterError = vi.fn();
  try {
    expect("serviceWorker" in navigator).toBe(true);
    stop = startServiceWorkerUpdates({ reportError, onRegisterError });
    expect(reportError).not.toHaveBeenCalled();
    expect(onRegisterError).not.toHaveBeenCalled();
    expect(useAppUpdate.getState()).toEqual({ status: "idle" });
  } finally {
    if (ownOriginal) {
      Object.defineProperty(navigator, "serviceWorker", ownOriginal);
    } else if (original) {
      Reflect.deleteProperty(navigator, "serviceWorker");
    }
  }
});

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
  expect(useAppUpdate.getState()).toEqual({ status: "idle" });
});

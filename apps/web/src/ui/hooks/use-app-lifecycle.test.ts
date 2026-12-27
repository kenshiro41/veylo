const leave = () => {
  const event = new Event("beforeunload", { cancelable: true });
  window.dispatchEvent(event);
  return event.defaultPrevented;
};
import { createElement, StrictMode } from "react";
import { flushSync } from "react-dom";
import { type Root, createRoot } from "react-dom/client";
import { assert, afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import {
  AUTO_LOCK_STORAGE_KEY,
  readAutoLockMinutes,
  writeAutoLockMinutes,
} from "@/application/lifecycle/auto-lock.client";
import { BrowserRuntimeOwner } from "@/ui/browser-runtime-owner";
import { useAppLifecycle } from "@/ui/hooks/use-app-lifecycle";
import legacy from "../../../../../tests/fixtures/legacy-backup.json";
const vault = vi.hoisted(() => ({
  state: {
    phase: "open",
    unsaved: 0,
    hasBundle: false,
    approved: undefined as boolean | undefined,
  },
  initialize: vi.fn(),
  lock: vi.fn(),
  poll: vi.fn(),
  resume: vi.fn(),
  watch: vi.fn(),
  watchDevices: vi.fn(),
  report: vi.fn(),
  listeners: new Set<(state: { phase: string }) => void>(),
  subscribe: vi.fn<(listener: (state: { phase: string }) => void) => () => void>(),
}));
vi.mock("@/application/vault.client", () => ({
  initialize: vault.initialize,
  lockVault: vault.lock,
  pollSync: vault.poll,
  resumeSync: vault.resume,
  watchVault: vault.watch,
  watchDevices: vault.watchDevices,
  report: vault.report,
  useVault: {
    getState: () => ({
      ...vault.state,
      bundle: vault.state.hasBundle ? legacy.bundle : undefined,
      session:
        vault.state.approved === undefined
          ? null
          : { approved: vault.state.approved, userId: "user", deviceId: "device" },
    }),
    subscribe: vault.subscribe,
  },
}));
let root: Root;
let container: HTMLDivElement;
const locked = vi.fn();
function Lifecycle() {
  useAppLifecycle(locked);
  return null;
}
beforeEach(() => {
  localStorage.removeItem(AUTO_LOCK_STORAGE_KEY);
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-11-12T00:00:00Z"));
  vault.state.phase = "open";
  vault.state.unsaved = 0;
  vault.state.hasBundle = false;
  vault.state.approved = undefined;
  vault.initialize.mockReset().mockImplementation(async () => {});
  vault.listeners.clear();
  vault.lock.mockReset().mockImplementation(async () => {
    vault.state.phase = "locked";
    for (const listener of vault.listeners) listener({ phase: "locked" });
  });
  vault.poll.mockReset();
  vault.resume.mockReset();
  vault.report.mockReset();
  vault.subscribe.mockReset().mockImplementation((listener) => {
    vault.listeners.add(listener);
    return () => {
      vault.listeners.delete(listener);
    };
  });
  locked.mockReset();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  flushSync(() => root.unmount());
  container.remove();
  localStorage.removeItem(AUTO_LOCK_STORAGE_KEY);
  vi.useRealTimers();
});
const mount = () =>
  flushSync(() =>
    root.render(
      createElement(
        StrictMode,
        null,
        createElement(BrowserRuntimeOwner, null, createElement(Lifecycle)),
      ),
    ),
  );
it("keeps one periodic sync after Strict Mode remounting and handles reconnection", async () => {
  mount();
  await vi.advanceTimersByTimeAsync(30000);
  expect(vault.poll).toHaveBeenCalledTimes(1);
  window.dispatchEvent(new Event("online"));
  expect(vault.poll).toHaveBeenCalledTimes(1);
  expect(vault.resume).toHaveBeenCalledTimes(1);
});
it("pauses the fallback in hidden tabs and restarts its interval on return", async () => {
  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
  try {
    mount();
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(85000);
    expect(vault.poll).not.toHaveBeenCalled();
    hidden.mockReturnValue(false);
    document.dispatchEvent(new Event("visibilitychange"));
    expect(vault.resume).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(25000);
    expect(vault.poll).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(5000);
    expect(vault.poll).toHaveBeenCalledTimes(1);
  } finally {
    hidden.mockRestore();
  }
});
it("skips polling a locked vault that already has keys and resumes polling after unlock", async () => {
  mount();
  vault.state.phase = "locked";
  vault.state.hasBundle = true;
  await vi.advanceTimersByTimeAsync(90000);
  expect(vault.poll).not.toHaveBeenCalled();
  vault.state.phase = "open";
  await vi.advanceTimersByTimeAsync(30000);
  expect(vault.poll).toHaveBeenCalledTimes(1);
});
it.for(["pointerdown", "keydown"])(
  "resets the idle deadline on %s and locks only an open vault",
  async (activity) => {
    mount();
    await vi.advanceTimersByTimeAsync(295000);
    expect(vault.lock).not.toHaveBeenCalled();
    window.dispatchEvent(new Event(activity));
    await vi.advanceTimersByTimeAsync(295000);
    expect(vault.lock).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(5000);
    expect(vault.lock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(300000);
    expect(vault.lock).toHaveBeenCalledTimes(1);
  },
);
it("removes timers and external event subscriptions when unmounted", async () => {
  mount();
  window.dispatchEvent(new Event("veylo:locked"));
  expect(locked).toHaveBeenCalledTimes(1);
  flushSync(() => root.render(null));
  window.dispatchEvent(new Event("online"));
  window.dispatchEvent(new Event("veylo:locked"));
  await vi.advanceTimersByTimeAsync(600000);
  expect(vault.poll).not.toHaveBeenCalled();
  expect(vault.lock).not.toHaveBeenCalled();
  expect(locked).toHaveBeenCalledTimes(1);
});
it("warns before leaving only while changes have not reached local storage and flushes first", () => {
  const flushed = vi.fn();
  window.addEventListener("veylo:flush", flushed);
  try {
    mount();
    expect(leave()).toBe(false);
    expect(flushed).toHaveBeenCalledTimes(1);
    vault.state.unsaved = 1;
    expect(leave()).toBe(true);
    expect(flushed).toHaveBeenCalledTimes(2);
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
    document.dispatchEvent(new Event("visibilitychange"));
    hidden.mockRestore();
    expect(flushed).toHaveBeenCalledTimes(3);
    vault.state.unsaved = 0;
    expect(leave()).toBe(false);
    flushSync(() => root.render(null));
    vault.state.unsaved = 1;
    expect(leave()).toBe(false);
  } finally {
    window.removeEventListener("veylo:flush", flushed);
  }
});
it("reports initialization and automatic lock failures", async () => {
  vault.initialize.mockRejectedValue(new Error("Initialization failed"));
  vault.lock.mockRejectedValue(new Error("Lock failed"));
  mount();
  await vi.advanceTimersByTimeAsync(300000);
  expect(vault.report).toHaveBeenCalledWith(
    expect.objectContaining({ message: "Initialization failed" }) as unknown,
  );
  expect(vault.report).toHaveBeenCalledWith(
    expect.objectContaining({ message: "Lock failed" }) as unknown,
  );
});
it.for([
  { event: "pointerdown", target: () => window },
  { event: "keydown", target: () => window },
  { event: "focus", target: () => window },
  { event: "visibilitychange", target: () => document },
  { event: "pageshow", target: () => window },
])(
  "checks the idle deadline before accepting $event after suspension",
  async ({ event, target }) => {
    mount();
    vi.setSystemTime(Date.now() + 300001);
    target().dispatchEvent(new Event(event));
    await Promise.resolve();
    expect(vault.lock).toHaveBeenCalledTimes(1);
  },
);
it.for(["pagehide", "pageshow"])(
  "locks only the current tab on %s around a cached page restoration without broadcasting",
  async (type) => {
    const listeners = vi.spyOn(window, "addEventListener");
    mount(); // Calling our handler directly avoids closing Vitest's own channel on pagehide.
    const listener = listeners.mock.calls.find(([name]) => name === type)?.[1];
    expect(listener).toBeTypeOf("function");
    assert(typeof listener === "function", "Expected an event listener");
    listener(new PageTransitionEvent(type, { persisted: true }));
    await Promise.resolve();
    expect(vault.lock).toHaveBeenCalledExactlyOnceWith(false, false);
    listeners.mockRestore();
  },
);
it("locks only the current tab on document freeze without broadcasting", async () => {
  mount();
  document.dispatchEvent(new Event("freeze"));
  await Promise.resolve();
  expect(vault.lock).toHaveBeenCalledExactlyOnceWith(false, false);
});
it("respects configurable idle lock minutes, falls back safely on invalid storage, and reacts to cross-tab changes", async () => {
  localStorage.setItem(AUTO_LOCK_STORAGE_KEY, "999");
  expect(readAutoLockMinutes()).toBe(5);
  writeAutoLockMinutes(15);
  mount();
  await vi.advanceTimersByTimeAsync(895000);
  expect(vault.lock).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(5000);
  expect(vault.lock).toHaveBeenCalledTimes(1);

  vault.state.phase = "open";
  for (const listener of vault.listeners) listener({ phase: "open" });
  writeAutoLockMinutes(30);
  await vi.advanceTimersByTimeAsync(600000);
  expect(vault.lock).toHaveBeenCalledTimes(1);
  localStorage.setItem(AUTO_LOCK_STORAGE_KEY, "5");
  window.dispatchEvent(new StorageEvent("storage", { key: AUTO_LOCK_STORAGE_KEY, newValue: "5" }));
  await Promise.resolve();
  expect(vault.lock).toHaveBeenCalledTimes(2);
});
it("starts a fresh idle deadline after an explicit unlock", async () => {
  vault.state.phase = "locked";
  mount();
  vi.setSystemTime(Date.now() + 300001);
  vault.state.phase = "open";
  for (const listener of vault.listeners) listener({ phase: "open" });
  window.dispatchEvent(new Event("focus"));
  await Promise.resolve();
  expect(vault.lock).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(300000);
  expect(vault.lock).toHaveBeenCalledTimes(1);
});

it("does not poll pending devices periodically and uses resumeSync on visibility/online", async () => {
  vault.state.phase = "locked";
  vault.state.approved = false;
  mount();
  await vi.advanceTimersByTimeAsync(65_000);
  expect(vault.poll).not.toHaveBeenCalled();
  window.dispatchEvent(new Event("online"));
  document.dispatchEvent(new Event("visibilitychange"));
  expect(vault.resume).toHaveBeenCalledTimes(2);
});

const renderScreen = (show: boolean) =>
  flushSync(() =>
    root.render(createElement(BrowserRuntimeOwner, null, show ? createElement(Lifecycle) : null)),
  );

it("keeps lifecycle subscriptions and the original idle deadline while screens change", async () => {
  renderScreen(false);
  expect(vault.initialize).not.toHaveBeenCalled();
  renderScreen(true);
  await vi.advanceTimersByTimeAsync(240000);
  renderScreen(false);
  vault.state.unsaved = 1;
  expect(leave()).toBe(true);
  await vi.advanceTimersByTimeAsync(30000);
  expect(vault.poll).toHaveBeenCalled();
  renderScreen(true);
  expect(vault.initialize).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(30000);
  expect(vault.lock).toHaveBeenCalledTimes(1);
});

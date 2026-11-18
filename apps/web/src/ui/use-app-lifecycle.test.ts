const leave = () => {
  const event = new Event("beforeunload", { cancelable: true });
  window.dispatchEvent(event);
  return event.defaultPrevented;
};
import { type Root, createRoot } from "react-dom/client";
import { requireValue } from "../../../../tests/fixtures/required";
import { createElement, StrictMode } from "react";
import { flushSync } from "react-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useAppLifecycle } from "./use-app-lifecycle";
import legacy from "../../../../tests/fixtures/legacy-backup.json";
const vault = vi.hoisted(() => ({
  state: { phase: "open", unsaved: 0, hasBundle: false },
  initialize: vi.fn(),
  lock: vi.fn(),
  sync: vi.fn(),
  report: vi.fn(),
  subscribe:
    vi.fn<
      (listener: (state: { phase: string }, previous: { phase: string }) => void) => () => void
    >(),
}));
vi.mock("../application/vault.client", () => ({
  initialize: vault.initialize,
  lockVault: vault.lock,
  syncInBackground: vault.sync,
  report: vault.report,
  useVault: {
    getState: () => ({ ...vault.state, bundle: vault.state.hasBundle ? legacy.bundle : undefined }),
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
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-11-12T00:00:00Z"));
  vault.state.phase = "open";
  vault.state.unsaved = 0;
  vault.state.hasBundle = false;
  vault.initialize.mockReset().mockImplementation(async () => {});
  vault.lock.mockReset().mockImplementation(async () => {
    vault.state.phase = "locked";
  });
  vault.sync.mockReset();
  vault.report.mockReset();
  vault.subscribe.mockReset().mockReturnValue(() => {});
  locked.mockReset();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  flushSync(() => root.unmount());
  container.remove();
  vi.useRealTimers();
});
const mount = () =>
  flushSync(() => root.render(createElement(StrictMode, null, createElement(Lifecycle))));
it("keeps one periodic sync after Strict Mode remounting and handles reconnection", async () => {
  mount();
  await vi.advanceTimersByTimeAsync(30000);
  expect(vault.sync).toHaveBeenCalledTimes(1);
  expect(vault.sync).toHaveBeenLastCalledWith({ ifIdle: true });
  window.dispatchEvent(new Event("online"));
  expect(vault.sync).toHaveBeenCalledTimes(2);
  expect(vault.sync).toHaveBeenLastCalledWith({ ifIdle: false });
});
it("pauses the fallback in hidden tabs and restarts its interval on return", async () => {
  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
  try {
    mount();
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(85000);
    expect(vault.sync).not.toHaveBeenCalled();
    hidden.mockReturnValue(false);
    document.dispatchEvent(new Event("visibilitychange"));
    expect(vault.sync).toHaveBeenCalledExactlyOnceWith({ ifIdle: false });
    await vi.advanceTimersByTimeAsync(25000);
    expect(vault.sync).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(5000);
    expect(vault.sync).toHaveBeenCalledTimes(2);
    expect(vault.sync).toHaveBeenLastCalledWith({ ifIdle: true });
  } finally {
    hidden.mockRestore();
  }
});
it("skips polling a locked vault that already has keys and resumes polling after unlock", async () => {
  mount();
  vault.state.phase = "locked";
  vault.state.hasBundle = true;
  await vi.advanceTimersByTimeAsync(90000);
  expect(vault.sync).not.toHaveBeenCalled();
  vault.state.phase = "open";
  await vi.advanceTimersByTimeAsync(30000);
  expect(vault.sync).toHaveBeenCalledOnce();
});
it.each(["pointerdown", "keydown"])(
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
  expect(vault.sync).not.toHaveBeenCalled();
  expect(vault.lock).not.toHaveBeenCalled();
  expect(locked).toHaveBeenCalledTimes(1);
});
it("warns before leaving only while changes have not reached local storage", () => {
  mount();
  expect(leave()).toBe(false);
  vault.state.unsaved = 1;
  expect(leave()).toBe(true);
  vault.state.unsaved = 0;
  expect(leave()).toBe(false);
  flushSync(() => root.render(null));
  vault.state.unsaved = 1;
  expect(leave()).toBe(false);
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
it.each(["pointerdown", "keydown", "focus", "visibilitychange", "pageshow"])(
  "checks the idle deadline before accepting %s after suspension",
  async (event) => {
    mount();
    vi.setSystemTime(Date.now() + 300001);
    const target = event === "visibilitychange" ? document : window;
    target.dispatchEvent(new Event(event));
    await Promise.resolve();
    expect(vault.lock).toHaveBeenCalledOnce();
  },
);
it.each(["pagehide", "pageshow"])("locks on %s around a cached page restoration", async (type) => {
  const listeners = vi.spyOn(window, "addEventListener");
  mount(); // Calling our handler directly avoids closing Vitest's own channel on pagehide.
  const listener = listeners.mock.calls.find(([name]) => name === type)?.[1];
  expect(listener).toBeTypeOf("function");
  if (typeof listener !== "function") throw new Error("Expected an event listener");
  listener(new PageTransitionEvent(type, { persisted: true }));
  await Promise.resolve();
  expect(vault.lock).toHaveBeenCalledOnce();
  listeners.mockRestore();
});
it("starts a fresh idle deadline after an explicit unlock", async () => {
  mount();
  vi.setSystemTime(Date.now() + 300001);
  const [subscriber] = requireValue(vault.subscribe.mock.calls.at(-1));
  subscriber({ phase: "open" }, { phase: "locked" });
  window.dispatchEvent(new Event("focus"));
  await Promise.resolve();
  expect(vault.lock).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(300000);
  expect(vault.lock).toHaveBeenCalledOnce();
});

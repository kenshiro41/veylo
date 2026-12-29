import { afterEach, assert, expect, it, onTestFinished, vi } from "vite-plus/test";
import {
  announceClientReady,
  parseInstallErrorReason,
  queryWorkerGen,
  replyClientQuery,
  type ServiceWorkerLike,
} from "./sw-update-helpers.client";

const generation = "0123456789abcdef";
const type = "VEYLO_SW_INSTALL_ERROR";
function worker(postMessage: ServiceWorkerLike["postMessage"]): ServiceWorkerLike {
  return Object.assign(new EventTarget(), { state: "activated" as const, postMessage });
}

afterEach(() => {
  vi.useRealTimers();
});

it("accepts a 120-character install reason", () => {
  const reason = "ASSET_VALIDATION_FAILED:/assets/main.js".padEnd(120, "a");
  expect(parseInstallErrorReason(new MessageEvent("message", { data: { type, reason } }))).toBe(
    reason,
  );
});
it.for([
  { type, reason: "a".repeat(121) },
  { type, reason: "invalid reason" },
  { type, reason: "" },
  { type },
  { reason: "HTML_FETCH_FAILED" },
  { type, reason: 1 },
  { type: "other", reason: "HTML_FETCH_FAILED" },
])("rejects malformed install errors %j", (data) => {
  expect(parseInstallErrorReason(new MessageEvent("message", { data }))).toBeNull();
});

it.for([
  { value: generation, expected: generation },
  { value: "0123456789abcdeg", expected: null },
  { value: "0123456789abcde", expected: null },
  { value: "0123456789ABCDEF", expected: null },
])("checks the worker generation $value", async ({ value, expected }) => {
  const target = worker((_, [port]) => {
    assert(port instanceof MessagePort);
    port.postMessage({ generation: value }, []);
  });
  expect(await queryWorkerGen(target, 1000)).toBe(expected);
});

it("waits for the timeout before giving up on a silent worker", async () => {
  vi.useFakeTimers();
  const settled = vi.fn();
  const result = queryWorkerGen(worker(vi.fn()), 300).then(settled);
  await vi.advanceTimersByTimeAsync(299);
  expect(settled).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  await result;
  expect(settled).toHaveBeenCalledWith(null);
});

it("handles missing workers and synchronous postMessage failures without waiting for timeout", async () => {
  vi.useFakeTimers();
  const target = worker(() => {
    throw new DOMException("detached", "InvalidStateError");
  });
  expect(await queryWorkerGen(null, 300)).toBeNull();
  expect(await queryWorkerGen(target, 300)).toBeNull();
  expect(() => announceClientReady(target, generation)).not.toThrow();
  expect(vi.getTimerCount()).toBe(0);
});

it("only answers client queries received as message events", () => {
  const { port1, port2 } = new MessageChannel();
  onTestFinished(() => {
    port1.close();
    port2.close();
  });
  const send = vi.spyOn(port1, "postMessage");
  const init = { data: { type: "VEYLO_SW_QUERY_CLIENT" }, ports: [port1] };
  replyClientQuery(Object.assign(new Event("message"), init), generation);
  replyClientQuery(new MessageEvent("message", { ...init, data: { type: "other" } }), generation);
  expect(send).not.toHaveBeenCalled();
  replyClientQuery(new MessageEvent("message", init), generation);
  expect(send).toHaveBeenCalledWith({ type: "VEYLO_SW_CLIENT_INFO", generation });
});

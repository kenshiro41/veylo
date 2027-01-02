import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { api } from "@veylo/api-client";
import { togglePush, type PushSettings } from "./push.client";

const endpoint = "https://fcm.googleapis.com/fcm/send/example";
const keys = { p256dh: "public", auth: "secret" };

function pushSubscription(
  subscription: Pick<PushSubscription, "endpoint" | "toJSON" | "unsubscribe">,
): PushSubscription {
  return {
    ...subscription,
    expirationTime: null,
    options: { userVisibleOnly: true, applicationServerKey: null },
    getKey: () => null,
  };
}

function pushSettings(
  subscription: Pick<PushSubscription, "endpoint" | "toJSON" | "unsubscribe">,
  signal = new AbortController().signal,
): PushSettings {
  const manager: PushManager = {
    getSubscription: vi.fn(async () => null),
    subscribe: vi.fn(async () => pushSubscription(subscription)),
    permissionState: vi.fn(async (): Promise<PermissionState> => "granted"),
  };
  return { manager, publicKey: "AQID", endpoint: null, signal };
}

beforeEach(() => {
  vi.stubGlobal("Notification", { requestPermission: vi.fn(async () => "granted") });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("removes the subscription when server registration fails", async () => {
  const failure = new Error("registration failed");
  vi.spyOn(api.v1.push, "subscribe").mockRejectedValue(failure);
  const unsubscribe = vi.fn(async () => true);
  const subscription = { endpoint, toJSON: () => ({ keys }), unsubscribe };

  await expect(togglePush(pushSettings(subscription))).rejects.toBe(failure);
  expect(unsubscribe).toHaveBeenCalledExactlyOnceWith();
});

it("removes the subscription when registration is cancelled", async () => {
  const controller = new AbortController();
  const aborted = new DOMException("Aborted", "AbortError");
  const started = Promise.withResolvers<void>();
  vi.spyOn(api.v1.push, "subscribe").mockImplementation(
    (_body, signal) =>
      new Promise((_resolve, reject) => {
        started.resolve();
        signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
      }),
  );
  const unsubscribe = vi.fn(async () => true);
  const subscription = { endpoint, toJSON: () => ({ keys }), unsubscribe };

  const pending = togglePush(pushSettings(subscription, controller.signal));
  await started.promise;
  controller.abort(aborted);

  await expect(pending).rejects.toBe(aborted);
  expect(unsubscribe).toHaveBeenCalledExactlyOnceWith();
});

it("removes the subscription when notification keys are missing", async () => {
  const subscribe = vi.spyOn(api.v1.push, "subscribe");
  const unsubscribe = vi.fn(async () => true);
  const subscription = { endpoint, toJSON: () => ({ keys: { p256dh: "public" } }), unsubscribe };

  await expect(togglePush(pushSettings(subscription))).rejects.toThrow(
    "通知の購読情報を取得できませんでした",
  );
  expect(unsubscribe).toHaveBeenCalledExactlyOnceWith();
  expect(subscribe).not.toHaveBeenCalled();
});

it("preserves the registration error when subscription cleanup fails", async () => {
  const failure = new Error("registration failed");
  vi.spyOn(api.v1.push, "subscribe").mockRejectedValue(failure);
  const unsubscribe = vi.fn(async () => {
    throw new Error("cleanup failed");
  });
  const subscription = { endpoint, toJSON: () => ({ keys }), unsubscribe };

  await expect(togglePush(pushSettings(subscription))).rejects.toBe(failure);
  expect(unsubscribe).toHaveBeenCalledExactlyOnceWith();
});

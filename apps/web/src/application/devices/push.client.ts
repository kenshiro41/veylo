import { api } from "@veylo/api-client";
import { decode, encode } from "@veylo/crypto";

export interface PushSettings {
  manager: PushManager;
  publicKey: string | null;
  endpoint: string | null;
  signal: AbortSignal;
}

export async function loadPushSettings(signal: AbortSignal): Promise<PushSettings | null> {
  if (typeof Notification === "undefined" || typeof PushManager === "undefined") return null;
  const browser: Partial<Pick<Navigator, "serviceWorker">> = navigator;
  const registration = await browser.serviceWorker?.getRegistration();
  if (!registration?.active) return null;
  const manager = registration.pushManager;
  const { publicKey, endpoint } = await api.v1.push.get(signal);
  return { manager, publicKey, endpoint, signal };
}

export async function togglePush({
  manager,
  publicKey,
  endpoint,
  signal,
}: PushSettings): Promise<string | null> {
  if (endpoint) {
    const subscription = await manager.getSubscription();
    await api.v1.push.unsubscribe(signal);
    if (subscription?.endpoint === endpoint) await subscription.unsubscribe();
    return null;
  }
  if (!publicKey || (await Notification.requestPermission()) !== "granted") return null;
  signal.throwIfAborted();
  const previous = await manager.getSubscription();
  const key = previous?.options.applicationServerKey;
  if (previous && key && encode(new Uint8Array(key)) !== publicKey) await previous.unsubscribe();
  signal.throwIfAborted();
  const subscription = await manager.subscribe({
    userVisibleOnly: true,
    applicationServerKey: decode(publicKey),
  });
  try {
    const { p256dh, auth } = subscription.toJSON().keys ?? {};
    if (!p256dh || !auth) throw new Error("通知の購読情報を取得できませんでした");
    await api.v1.push.subscribe({ endpoint: subscription.endpoint, p256dh, auth }, signal);
    return subscription.endpoint;
  } catch (error) {
    try {
      await subscription.unsubscribe();
    } catch {
      // Best-effort cleanup; keep the original failure.
    }
    throw error;
  }
}

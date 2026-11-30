import { useVault, watchDevices } from "@/application/vault.client";

type DeviceEvent = { hasPending: boolean; live: boolean };
type DeviceListener = (scope: string, event: DeviceEvent) => void;
const listeners = new Set<DeviceListener>();
let latest: { scope: string; hasPending: boolean } | null = null;

export function deviceConnectionScope(state: ReturnType<typeof useVault.getState>) {
  const session = state.session;
  if (!session) return null;
  if (session.approved && state.phase !== "open") return null;
  return `${session.approved ? "approved" : "pending"}:${session.userId}:${session.deviceId}`;
}

export function subscribeDeviceEvents(listener: DeviceListener) {
  listeners.add(listener);
  if (latest) listener(latest.scope, { hasPending: latest.hasPending, live: false });
  return () => {
    listeners.delete(listener);
  };
}

export function subscribeDeviceConnection() {
  let activeScope: string | null = null;
  let close: (() => void) | undefined;
  const update = (state: ReturnType<typeof useVault.getState>) => {
    const scope = deviceConnectionScope(state);
    if (scope === activeScope) return;
    activeScope = scope;
    latest = null;
    close?.();
    close = scope
      ? watchDevices((event) => {
          latest = { scope, hasPending: event.hasPending };
          for (const listener of listeners) listener(scope, event);
        })
      : undefined;
  };
  update(useVault.getState());
  const unsubscribe = useVault.subscribe(update);
  return () => {
    unsubscribe();
    close?.();
    latest = null;
  };
}

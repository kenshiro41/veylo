import { useSyncExternalStore } from "react";

export const AUTO_LOCK_STORAGE_KEY = "veylo-auto-lock-minutes";
export const AUTO_LOCK_EVENT = "veylo:auto-lock-changed";
export const AUTO_LOCK_MINUTES = [5, 15, 30] as const;
export type AutoLockMinutes = (typeof AUTO_LOCK_MINUTES)[number];
export const DEFAULT_AUTO_LOCK_MINUTES: AutoLockMinutes = 5;

export function parseAutoLockMinutes(raw: string | null | undefined): AutoLockMinutes {
  const parsed = Number(raw);
  return AUTO_LOCK_MINUTES.find((value) => value === parsed) ?? DEFAULT_AUTO_LOCK_MINUTES;
}

export function readAutoLockMinutes(): AutoLockMinutes {
  if (typeof localStorage === "undefined") return DEFAULT_AUTO_LOCK_MINUTES;
  return parseAutoLockMinutes(localStorage.getItem(AUTO_LOCK_STORAGE_KEY));
}

export function writeAutoLockMinutes(minutes: AutoLockMinutes) {
  const valid = parseAutoLockMinutes(String(minutes));
  localStorage.setItem(AUTO_LOCK_STORAGE_KEY, String(valid));
  window.dispatchEvent(new Event(AUTO_LOCK_EVENT));
}

export function subscribeAutoLockMinutes(listener: () => void) {
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key === AUTO_LOCK_STORAGE_KEY) listener();
  };
  window.addEventListener(AUTO_LOCK_EVENT, listener);
  window.addEventListener("storage", onStorage);
  return () => {
    window.removeEventListener(AUTO_LOCK_EVENT, listener);
    window.removeEventListener("storage", onStorage);
  };
}

export function useAutoLockMinutes(): AutoLockMinutes {
  return useSyncExternalStore(
    subscribeAutoLockMinutes,
    readAutoLockMinutes,
    () => DEFAULT_AUTO_LOCK_MINUTES,
  );
}

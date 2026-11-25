import { useSyncExternalStore } from "react";
import {
  type AutoLockMinutes,
  DEFAULT_AUTO_LOCK_MINUTES,
  readAutoLockMinutes,
  subscribeAutoLockMinutes,
} from "../../application/auto-lock.client";

export function useAutoLockMinutes(): AutoLockMinutes {
  return useSyncExternalStore(
    subscribeAutoLockMinutes,
    readAutoLockMinutes,
    () => DEFAULT_AUTO_LOCK_MINUTES,
  );
}

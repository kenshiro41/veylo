import { useEffect, useRef, useState } from "react";
import { report } from "@/application/vault.client";
export { run } from "@/application/run-action.client";
export function useAsyncAction() {
  const active = useRef(false);
  const running = useRef(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
    };
  }, []);
  const perform = async <T>(
    action: () => Promise<T>,
    success: string | ((result: T) => string) = "",
    completed?: (result: T) => void,
    onError?: (error: unknown) => void,
  ) => {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    setMessage("");
    return performAction(
      action,
      (result) => {
        if (!active.current) return;
        completed?.(result);
        setMessage(typeof success === "function" ? success(result) : success);
      },
      (error) => {
        if (onError) {
          report(error, { notify: false });
          if (active.current) onError(error);
        } else {
          report(error);
        }
      },
      () => {
        running.current = false;
        if (active.current) setBusy(false);
      },
    );
  };
  return { busy, message, perform };
}

async function performAction<T>(
  action: () => Promise<T>,
  complete: (result: T) => void,
  fail: (error: unknown) => void,
  finish: () => void,
) {
  try {
    complete(await action());
  } catch (error) {
    fail(error);
  } finally {
    finish();
  }
}

import { useEffect, useRef, useState } from "react";
import { report } from "../application/vault.client";

export function run(action: () => Promise<unknown>) {
  void (async () => {
    await action();
  })().catch(report);
}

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
    success = "",
    completed?: (result: T) => void,
  ) => {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    setMessage("");
    try {
      const result = await action();
      if (active.current) {
        completed?.(result);
        setMessage(success);
      }
    } catch (error) {
      report(error);
    } finally {
      running.current = false;
      if (active.current) setBusy(false);
    }
  };
  return { busy, message, perform };
}

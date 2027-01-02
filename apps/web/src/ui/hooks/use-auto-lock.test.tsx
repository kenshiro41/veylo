import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it } from "vite-plus/test";
import {
  DEFAULT_AUTO_LOCK_MINUTES,
  writeAutoLockMinutes,
} from "@/application/lifecycle/auto-lock.client";
import { useAutoLockMinutes } from "./use-auto-lock";

function AutoLockHarness() {
  const minutes = useAutoLockMinutes();
  return <output>{minutes}</output>;
}

afterEach(() => {
  writeAutoLockMinutes(DEFAULT_AUTO_LOCK_MINUTES);
});

it("reads and updates auto-lock minutes reactively on the client", () => {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    flushSync(() => root.render(<AutoLockHarness />));
    expect(host.textContent).toBe(String(DEFAULT_AUTO_LOCK_MINUTES));

    flushSync(() => writeAutoLockMinutes(5));
    expect(host.textContent).toBe("5");
  } finally {
    root.unmount();
    host.remove();
  }
});

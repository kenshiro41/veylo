import { renderToString } from "react-dom/server";
import { expect, it } from "vite-plus/test";
import { DEFAULT_AUTO_LOCK_MINUTES } from "@/application/lifecycle/auto-lock.client";
import { useAutoLockMinutes } from "./use-auto-lock";
import { useTheme } from "./use-theme";

function SsrHooksHarness() {
  const minutes = useAutoLockMinutes();
  const { dark } = useTheme();
  return <div>{`${minutes}:${dark ? "dark" : "light"}`}</div>;
}

it("returns deterministic server snapshots for useAutoLockMinutes and useTheme", () => {
  expect(renderToString(<SsrHooksHarness />)).toContain(`${DEFAULT_AUTO_LOCK_MINUTES}:light`);
});

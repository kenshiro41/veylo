import { expect, it, vi } from "vite-plus/test";
import { getRouter } from "@/router";
import { Route as WorkspaceRoute } from "@/routes/_workspace";

vi.mock("@tanstack/react-start", () => ({
  getGlobalStartContext: () => ({ nonce: "ssr-nonce-only", privateData: "not-for-client" }),
}));

it("keeps workspace route non-SSR and passes only nonce through router SSR context", () => {
  expect(WorkspaceRoute.options.ssr).toBe(false);
  expect(getRouter().options.ssr).toStrictEqual({ nonce: "ssr-nonce-only" });
});

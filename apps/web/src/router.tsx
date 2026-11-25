import { createRouter } from "@tanstack/react-router";
import { getGlobalStartContext } from "@tanstack/react-start";
import { routeTree } from "@/routeTree.gen";
export function getRouter() {
  const context = getGlobalStartContext() as { nonce?: string } | undefined;
  return createRouter({ routeTree, scrollRestoration: true, ssr: { nonce: context?.nonce } });
}
declare module "@tanstack/react-router" {
  interface Register {
    router: ReturnType<typeof getRouter>;
  }
}

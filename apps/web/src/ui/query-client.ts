import { QueryCache, QueryClient } from "@tanstack/react-query";
import { report } from "../application/vault.client";

export const queryKeys = {
  devicesRoot: ["devices"] as const,
  devices: (userId?: string) => ["devices", "list", userId] as const,
  deviceSettings: (userId?: string) => ["devices", "settings", userId] as const,
  passkeys: (userId?: string) => ["auth", "passkeys", userId] as const,
  workspaceMembers: (userId: string | undefined, workspaceId: string) =>
    ["workspaces", workspaceId, "members", userId] as const,
  disabledWorkspaceMembers: (workspaceId: string) =>
    ["workspaces", workspaceId, "members", "disabled"] as const,
};

export function createQueryClient() {
  return new QueryClient({
    queryCache: new QueryCache({
      onError: (error) => {
        report(error);
      },
    }),
    defaultOptions: {
      queries: {
        retry: false,
        refetchOnWindowFocus: false,
        refetchOnReconnect: false,
        gcTime: 60 * 60 * 1000, // 1 hour
      },
      mutations: {
        retry: false,
      },
    },
  });
}

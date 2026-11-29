import { QueryCache, QueryClient } from "@tanstack/react-query";
import { report } from "@/application/vault.client";

export const queryKeys = {
  devicesRoot: ["devices"] as const,
  workspacesRoot: ["workspaces"] as const,
  devices: (userId?: string, deviceId?: string) => ["devices", "list", userId, deviceId] as const,
  deviceApproval: (userId?: string, deviceId?: string) =>
    ["devices", "approval", userId, deviceId] as const,
  deviceSettings: (userId?: string, deviceId?: string) =>
    ["devices", "settings", userId, deviceId] as const,
  passkeys: (userId?: string, deviceId?: string) => ["auth", "passkeys", userId, deviceId] as const,
  localPasskeys: (accountId?: string) => ["auth", "local-passkeys", accountId] as const,
  workspaceMembers: (
    userId: string | undefined,
    deviceId: string | undefined,
    workspaceId: string,
  ) => ["workspaces", workspaceId, "members", userId, deviceId] as const,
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
        gcTime: 0,
      },
      mutations: {
        retry: false,
      },
    },
  });
}

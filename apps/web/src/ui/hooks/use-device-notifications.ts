import { type QueryClient, QueryObserver } from "@tanstack/react-query";
import { type Dispatch, type SetStateAction, useEffect, useState } from "react";
import { listDevicesAndRememberRevocations } from "@/application/devices/device-rotation.client";
import { useVault, watchDevices } from "@/application/vault.client";
import { queryKeys } from "@/ui/query-client";
import { type Device } from "@veylo/shared";

type DeviceQuerySnapshot = {
  scope: string | null;
  devices: Device[];
  isLoading: boolean;
};

function notificationScope(
  isApprovedOpen: boolean,
  session: ReturnType<typeof useVault.getState>["session"],
) {
  if (!session) return null;
  if (isApprovedOpen) return `approved:${session.userId}:${session.deviceId}`;
  return !session.approved ? `pending:${session.userId}:${session.deviceId}` : null;
}

function handleDeviceNotification({
  event,
  scope,
  userId,
  deviceId,
  queryClient,
  setFetchScope,
}: {
  event: { hasPending: boolean; live: boolean };
  scope: string;
  userId: string;
  deviceId: string;
  queryClient: QueryClient;
  setFetchScope: Dispatch<SetStateAction<string | null>>;
}) {
  if (event.hasPending) {
    setFetchScope((current) => {
      if (current === scope || event.live)
        queryClient
          .invalidateQueries({ queryKey: queryKeys.devices(userId, deviceId) })
          .catch(() => {});
      return scope;
    });
  } else {
    setFetchScope((current) => (current === scope ? null : current));
    queryClient.removeQueries({ queryKey: queryKeys.devices(userId, deviceId) });
  }
  if (event.live) {
    queryClient
      .invalidateQueries({
        queryKey: queryKeys.deviceSettings(userId, deviceId),
        refetchType: "active",
      })
      .catch(() => {});
  }
}

function usePendingDevicesObserver(
  queryClient: QueryClient,
  activeScope: string | null,
  userId?: string,
  deviceId?: string,
) {
  const [snapshot, setSnapshot] = useState<DeviceQuerySnapshot>({
    scope: null,
    devices: [],
    isLoading: false,
  });

  useEffect(() => {
    if (!activeScope || !userId || !deviceId) return;
    const observer = new QueryObserver<Device[]>(queryClient, {
      queryKey: queryKeys.devices(userId, deviceId),
      queryFn: ({ signal }) => listDevicesAndRememberRevocations(userId, signal),
    });
    const unsubscribe = observer.subscribe((result) => {
      setSnapshot({
        scope: activeScope,
        devices: result.data ?? [],
        isLoading: result.isPending,
      });
    });
    return () => {
      unsubscribe();
      observer.destroy();
    };
  }, [activeScope, userId, deviceId, queryClient]);

  const active = Boolean(activeScope && snapshot.scope === activeScope);
  return {
    pendingDevices: active ? snapshot.devices.filter((device) => device.status === "pending") : [],
    isLoading: Boolean(activeScope && (!active || snapshot.isLoading)),
  };
}

export function useDeviceNotifications(queryClient: QueryClient) {
  const phase = useVault((state) => state.phase);
  const session = useVault((state) => state.session);
  const isApprovedOpen = phase === "open" && Boolean(session?.approved);
  const scope = notificationScope(isApprovedOpen, session);
  const [fetchScope, setFetchScope] = useState<string | null>(null);
  const [modalScope, setModalScope] = useState<string | null>(null);

  useEffect(() => {
    if (!scope) return;
    return watchDevices((event) => {
      if (!isApprovedOpen || !session) return;
      handleDeviceNotification({
        event,
        scope,
        userId: session.userId,
        deviceId: session.deviceId,
        queryClient,
        setFetchScope,
      });
    });
  }, [scope, isApprovedOpen, session, queryClient]);

  const activeScope = isApprovedOpen && scope && fetchScope === scope ? scope : null;
  const { pendingDevices, isLoading } = usePendingDevicesObserver(
    queryClient,
    activeScope,
    session?.userId,
    session?.deviceId,
  );

  const openModal = () => {
    setFetchScope(scope);
    setModalScope(scope);
  };

  const closeModal = () => {
    setModalScope(null);
    if (!pendingDevices.length && session) {
      setFetchScope(null);
      queryClient.removeQueries({ queryKey: queryKeys.devices(session.userId, session.deviceId) });
    }
  };

  const reset = () => {
    setModalScope(null);
    setFetchScope(null);
  };

  return {
    pendingDevices,
    modalOpen: Boolean(scope && modalScope === scope),
    openModal,
    closeModal,
    reset,
    isLoading,
  };
}

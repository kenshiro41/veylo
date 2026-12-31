import { type QueryClient, QueryObserver } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import {
  deviceConnectionScope,
  subscribeDeviceEvents,
} from "@/application/lifecycle/device-connection.client";
import { listDevicesAndRememberRevocations, useVault } from "@/application/vault.client";
import { queryKeys } from "@/ui/query-client";
import { type Device } from "@veylo/shared";

type DeviceQuerySnapshot = {
  scope: string | null;
  devices: Device[];
  isLoading: boolean;
};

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
  const userId = useVault((state) => state.session?.userId);
  const deviceId = useVault((state) => state.session?.deviceId);
  const approved = useVault((state) => state.session?.approved);
  const isApprovedOpen = phase === "open" && approved === true;
  const scope = useVault(deviceConnectionScope);
  const [fetchScope, setFetchScope] = useState<string | null>(null);
  // Consecutive socket events can arrive before React commits the new scope.
  const fetchScopeRef = useRef<string | null>(null);
  const [deferredIds, setDeferredIds] = useState<Set<string>>(() => new Set());
  const [modalScope, setModalScope] = useState<string | null>(null);

  useEffect(() => {
    if (!isApprovedOpen || !scope || !userId || !deviceId) return;
    return subscribeDeviceEvents((eventScope, event) => {
      if (eventScope !== scope) return;
      const queryKey = queryKeys.devices(userId, deviceId);
      const currentScope = fetchScopeRef.current;
      if (event.hasPending || currentScope === scope) {
        const nextScope = event.hasPending ? scope : null;
        fetchScopeRef.current = nextScope;
        setFetchScope(nextScope);
      }
      if (event.hasPending) {
        if (currentScope === scope || event.live) {
          queryClient.invalidateQueries({ queryKey }).catch(() => {});
        }
      } else {
        queryClient.removeQueries({ queryKey });
      }
      if (event.live) {
        queryClient
          .invalidateQueries({
            queryKey: queryKeys.deviceSettings(userId, deviceId),
            refetchType: "active",
          })
          .catch(() => {});
      }
    });
  }, [scope, isApprovedOpen, userId, deviceId, queryClient]);

  const activeScope = isApprovedOpen && fetchScope === scope ? scope : null;
  const { pendingDevices, isLoading } = usePendingDevicesObserver(
    queryClient,
    activeScope,
    userId,
    deviceId,
  );

  const updateFetchScope = (next: string | null) => {
    fetchScopeRef.current = next;
    setFetchScope(next);
  };

  const openModal = () => {
    updateFetchScope(scope);
    setModalScope(scope);
  };

  const closeModal = () => {
    setModalScope(null);
    if (!pendingDevices.length && userId && deviceId) {
      updateFetchScope(null);
      queryClient.removeQueries({ queryKey: queryKeys.devices(userId, deviceId) });
    }
  };

  const defer = () => setDeferredIds(new Set(pendingDevices.map((device) => device.id)));

  const reset = () => {
    setDeferredIds(new Set());
    setModalScope(null);
    updateFetchScope(null);
  };

  return {
    pendingDevices: pendingDevices.filter((device) => !deferredIds.has(device.id)),
    defer,
    modalOpen: Boolean(scope && modalScope === scope),
    openModal,
    closeModal,
    reset,
    isLoading,
  };
}

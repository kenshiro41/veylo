import { useVault } from "@/application/vault-state.client";
import { type Session } from "../../packages/shared/src/index";

export function testSession(approved = true, deviceId = crypto.randomUUID()): Session {
  return { approved, deviceId, userId: useVault.getState().bundle?.id ?? crypto.randomUUID() };
}

export function managedSession(deviceId = crypto.randomUUID(), current = true) {
  return { managementId: crypto.randomUUID(), current, deviceId, createdAt: 1, expiresAt: 2 };
}

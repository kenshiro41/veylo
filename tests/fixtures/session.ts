import { useVault } from "@/application/vault-state.client";
import { type Session } from "../../packages/shared/src/index";

export function testSession(approved = true, deviceId = crypto.randomUUID()): Session {
  return { approved, deviceId, userId: useVault.getState().bundle?.id ?? crypto.randomUUID() };
}

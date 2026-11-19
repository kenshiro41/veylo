import { type Session } from "../../packages/shared/src/index";
import { useVault } from "../../apps/web/src/application/vault-state.client";

export function testSession(approved = true, deviceId = crypto.randomUUID()): Session {
  return { approved, deviceId, userId: useVault.getState().bundle?.id ?? crypto.randomUUID() };
}

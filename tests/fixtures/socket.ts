import * as vb from "valibot";
import { useVault, watchVault } from "@/application/vault.client";
import {
  keyBundleSchema,
  recordSchema,
  syncFingerprint,
  workspaceFingerprint,
  type Workspace,
} from "../../packages/shared/src/index";
import { initial } from "../vault.fixture";

export function personalWorkspace(): Workspace {
  return { id: initial.bundle.vaults[0].id, ownerId: initial.bundle.id, metadata: null };
}

export async function statusFrame(
  cursor: number,
  workspaces: Workspace[],
  page?: { id: string; version: number },
) {
  return {
    type: "status" as const,
    selective: true,
    cursor,
    keys: await syncFingerprint([1, vb.parse(keyBundleSchema, initial.bundle)]),
    workspaces: await workspaceFingerprint(workspaces),
    ...(page ? { page } : {}),
  };
}

export class FakeSocket extends EventTarget {
  static OPEN = 1;
  static instances: FakeSocket[] = [];
  readyState = 0;
  sent: string[] = [];
  constructor(
    readonly url: URL,
    private onSend?: (sock: FakeSocket, data: string) => void,
  ) {
    super();
    FakeSocket.instances.push(this);
  }
  open() {
    if (this.readyState === 3) return;
    this.readyState = 1;
    this.dispatchEvent(new Event("open"));
  }
  send(data: string) {
    this.sent.push(data);
    this.onSend?.(this, data);
  }
  deliver(message: unknown) {
    this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(message) }));
  }
  close(code = 1000, reason = "") {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.dispatchEvent(new CloseEvent("close", { code, reason }));
  }
}

export function vaultScope(state: ReturnType<typeof useVault.getState>) {
  return state.phase === "open" &&
    state.session?.approved &&
    !state.pendingKeys &&
    state.workspaceId
    ? `${state.session.userId}:${state.session.deviceId}:${state.workspaceId}`
    : null;
}

export function parseWsFrame(data: string) {
  return vb.parse(recordSchema, JSON.parse(data));
}

export function mountScopeWatcher() {
  let close = watchVault();
  const unsub = useVault.subscribe((next, prev) => {
    if (vaultScope(next) === vaultScope(prev)) return;
    close?.();
    close = watchVault();
  });
  return () => {
    unsub();
    close?.();
  };
}

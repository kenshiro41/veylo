import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import type { PasskeySummary } from "@veylo/shared";

type MockVault = {
  accountId: string;
  session: {
    userId: string;
    deviceId: string;
    approved: boolean;
    hasRecoveryKey: boolean;
  } | null;
  approvalRequest: unknown;
  bundle: { passkeyAccess?: unknown } | null;
};

const {
  addPasskeyMock,
  listLocalPasskeysMock,
  migrateToPasskeyMock,
  registerRecoveryKeyMock,
  revokePasskeyMock,
  listApiPasskeysMock,
  vaultState,
} = vi.hoisted(() => ({
  addPasskeyMock: vi.fn(),
  listLocalPasskeysMock: vi.fn(),
  migrateToPasskeyMock: vi.fn(),
  registerRecoveryKeyMock: vi.fn(),
  revokePasskeyMock: vi.fn(),
  listApiPasskeysMock: vi.fn(),
  vaultState: {
    accountId: "acc-1",
    session: {
      userId: "user-1",
      deviceId: "dev-1",
      approved: true,
      hasRecoveryKey: false,
    },
    approvalRequest: null,
    bundle: { passkeyAccess: { v: 1 } },
  } as MockVault,
}));

vi.mock("@/application/vault.client", () => {
  const useVault = Object.assign(
    (selector: (state: MockVault) => unknown) => selector(vaultState),
    { getState: () => vaultState },
  );
  return {
    useVault,
    addPasskey: addPasskeyMock,
    listLocalPasskeys: listLocalPasskeysMock,
    migrateToPasskey: migrateToPasskeyMock,
    registerRecoveryKey: registerRecoveryKeyMock,
    revokePasskey: revokePasskeyMock,
  };
});

vi.mock("@veylo/api-client", () => ({
  api: {
    v1: {
      auth: {
        passkeys: {
          list: listApiPasskeysMock,
        },
      },
    },
  },
}));

import {
  LocalPasskeySettings,
  PasskeySettings,
  RecoverySettings,
} from "@/ui/devices/passkeys-section.client";

let container: HTMLDivElement;
let root: Root | undefined;
let queryClient: QueryClient;

beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  vi.clearAllMocks();
  vaultState.session = {
    userId: "user-1",
    deviceId: "dev-1",
    approved: true,
    hasRecoveryKey: false,
  };
  vaultState.approvalRequest = null;
  vaultState.bundle = { passkeyAccess: { v: 1 } };
  addPasskeyMock.mockResolvedValue(undefined);
  migrateToPasskeyMock.mockResolvedValue(undefined);
  registerRecoveryKeyMock.mockResolvedValue(undefined);
  revokePasskeyMock.mockResolvedValue(undefined);
  const samplePasskeys: PasskeySummary[] = [
    { id: "pk-11111111", name: "MacBook", unlocks: true, deviceType: "multiDevice" },
    { id: "pk-22222222", name: "", unlocks: false, deviceType: "singleDevice" },
  ];
  listApiPasskeysMock.mockResolvedValue(samplePasskeys);
  listLocalPasskeysMock.mockResolvedValue([
    { id: "local-11111111", name: "USB Key", unlocks: true, deviceType: "singleDevice" },
    { id: "local-22222222", name: "Backup Key", unlocks: false, deviceType: "multiDevice" },
  ]);
});

afterEach(() => {
  flushSync(() => root?.unmount());
  root = undefined;
  queryClient.clear();
  container.remove();
});

function setInput(input: HTMLInputElement, value: string) {
  Reflect.set(HTMLInputElement.prototype, "value", value, input);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

function requireInput(selector: string): HTMLInputElement {
  const el = container.querySelector<HTMLInputElement>(selector);
  if (!el) throw new Error(`Input not found: ${selector}`);
  return el;
}

function findButton(label: string): HTMLButtonElement {
  const btn = Array.from(container.querySelectorAll("button")).find((b) =>
    b.textContent.includes(label),
  );
  if (!btn) throw new Error(`Button not found: ${label}`);
  return btn;
}

it("registers spare passkey, lists/revokes cloud passkeys, and runs passkey migration", async () => {
  root = createRoot(container);
  flushSync(() => {
    root?.render(
      <QueryClientProvider client={queryClient}>
        <PasskeySettings busy={false} />
      </QueryClientProvider>,
    );
  });

  // Register a named spare passkey
  const nameInput = requireInput('input[placeholder*="ノートPC"]');
  flushSync(() => {
    setInput(nameInput, "Work Laptop");
  });
  const spareForm = nameInput.closest("form");
  flushSync(() => {
    spareForm?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
  await vi.waitFor(() => {
    expect(addPasskeyMock).toHaveBeenCalledWith(undefined, "Work Laptop");
    expect(container.textContent).toContain("予備のパスキーを登録しました");
  });

  // Load registered passkeys and revoke one
  findButton("登録済みパスキーを表示").click();
  await vi.waitFor(() => {
    expect(container.textContent).toContain("MacBook · オフライン解除に対応 · 同期型");
    expect(container.textContent).toContain("22222222 · ログイン用 · 端末固有");
  });
  findButton("パスキーを失効").click();
  await vi.waitFor(() => {
    expect(revokePasskeyMock).toHaveBeenCalledWith("pk-11111111");
  });

  // Migrate to passkey via recovery key confirmation
  const rkInputs = Array.from(container.querySelectorAll<HTMLInputElement>("input")).filter(
    (el) => el !== nameInput,
  );
  const migrateInput = rkInputs[0];
  flushSync(() => {
    setInput(migrateInput, "RK-MIGRATE");
  });
  flushSync(() => {
    migrateInput
      .closest("form")
      ?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
  await vi.waitFor(() => {
    expect(migrateToPasskeyMock).toHaveBeenCalledWith("RK-MIGRATE");
    expect(container.textContent).toContain("パスキーで保管庫を解除できるようになりました");
  });
});

it("renders RecoverySettings when eligible and hides it when recovery key already exists", async () => {
  root = createRoot(container);
  flushSync(() => {
    root?.render(
      <QueryClientProvider client={queryClient}>
        <RecoverySettings />
      </QueryClientProvider>,
    );
  });

  const rkInput = requireInput("input");
  flushSync(() => {
    setInput(rkInput, "RK-REG");
  });
  flushSync(() => {
    rkInput
      .closest("form")
      ?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
  await vi.waitFor(() => {
    expect(registerRecoveryKeyMock).toHaveBeenCalledWith("RK-REG");
    expect(container.textContent).toContain("復旧用認証鍵を登録しました");
  });

  vaultState.session = {
    userId: "user-1",
    deviceId: "dev-1",
    approved: true,
    hasRecoveryKey: true,
  };
  flushSync(() => {
    root?.render(
      <QueryClientProvider client={queryClient}>
        <RecoverySettings />
      </QueryClientProvider>,
    );
  });
  expect(container.textContent).toBe("");
});

it("manages local passkeys: register with name & recovery key, list, and revoke", async () => {
  root = createRoot(container);
  flushSync(() => {
    root?.render(
      <QueryClientProvider client={queryClient}>
        <LocalPasskeySettings busy={false} />
      </QueryClientProvider>,
    );
  });

  const inputs = Array.from(container.querySelectorAll<HTMLInputElement>("input"));
  flushSync(() => {
    setInput(inputs[0], "YubiKey");
    setInput(inputs[1], "RK-LOCAL");
  });
  flushSync(() => {
    inputs[0]
      .closest("form")
      ?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
  await vi.waitFor(() => {
    expect(addPasskeyMock).toHaveBeenCalledWith("RK-LOCAL", "YubiKey");
    expect(container.textContent).toContain("予備のパスキーを登録しました");
  });

  findButton("登録済みパスキーを表示").click();
  await vi.waitFor(() => {
    expect(container.textContent).toContain("USB Key · オフライン解除に対応 · 端末固有");
  });
  findButton("パスキーを失効").click();
  await vi.waitFor(() => {
    expect(revokePasskeyMock).toHaveBeenCalledWith("local-11111111");
  });
});

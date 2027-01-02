import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import type * as AutoLockMod from "@/application/lifecycle/auto-lock.client";

type MockVaultState = {
  phase: string;
  readOnly: boolean;
  personalId: string | null;
  shareVaultId: string | null;
};

const {
  backupMock,
  deleteLocalDataMock,
  estimateLocalBackupSizeMock,
  switchWorkspaceMock,
  writeAutoLockMinutesMock,
  vaultState,
} = vi.hoisted(() => ({
  backupMock: vi.fn(),
  deleteLocalDataMock: vi.fn(),
  estimateLocalBackupSizeMock: vi.fn(),
  switchWorkspaceMock: vi.fn(),
  writeAutoLockMinutesMock: vi.fn(),
  vaultState: {
    phase: "open",
    readOnly: false,
    personalId: "personal-1",
    shareVaultId: null,
  } as MockVaultState,
}));

vi.mock("@/application/backup/backup.client", () => ({
  BACKUP_LIMIT_MIB: 50,
}));

vi.mock("@/application/lifecycle/auto-lock.client", async (importOriginal) => {
  const actual = await importOriginal<typeof AutoLockMod>();
  return {
    ...actual,
    writeAutoLockMinutes: writeAutoLockMinutesMock,
  };
});

vi.mock("@/application/vault.client", () => {
  const useVault = Object.assign(
    (selector: (state: MockVaultState) => unknown) => selector(vaultState),
    { getState: () => vaultState },
  );
  return {
    useVault,
    backup: backupMock,
    deleteLocalData: deleteLocalDataMock,
    estimateLocalBackupSize: estimateLocalBackupSizeMock,
    switchWorkspace: switchWorkspaceMock,
    isWorkspaceReadOnly: (s: MockVaultState) => s.readOnly,
  };
});

vi.mock("@/ui/editor/share-dialog.client", () => ({
  selectPersonalShareVaultId: (s: MockVaultState) => s.personalId,
  selectShareVaultId: (s: MockVaultState) => s.shareVaultId,
}));

vi.mock("@/ui/hooks/use-auto-lock", () => ({
  useAutoLockMinutes: () => 15,
}));

vi.mock("@/ui/app-update-banner.client", () => ({
  SettingsUpdateAction: () => <div data-testid="update-action" />,
}));
vi.mock("@/ui/devices/devices.client", () => ({
  default: () => <div data-testid="device-settings" />,
}));
vi.mock("@/ui/devices/passkeys-section.client", () => ({
  RecoverySettings: () => <div data-testid="recovery-settings" />,
}));
vi.mock("@/ui/settings/account-erasure.client", () => ({
  AccountErasureSettings: () => <div data-testid="account-erasure" />,
}));
vi.mock("@/ui/settings/compromise-settings.client", () => ({
  CompromiseSettings: () => <div data-testid="compromise-settings" />,
}));
vi.mock("@/ui/settings/rotation-settings.client", () => ({
  RevocationRotationNotice: ({ onReview }: { onReview: () => void }) => (
    <button type="button" onClick={onReview}>
      review-rotation
    </button>
  ),
  RotationSettings: () => <div data-testid="rotation-settings" />,
}));
vi.mock("@/ui/settings/settings-install.client", () => ({
  SettingsInstallAction: () => <div data-testid="install-action" />,
}));
vi.mock("@/ui/settings/storage-settings.client", () => ({
  StorageSettings: () => <div data-testid="storage-settings" />,
}));
vi.mock("@/ui/workspaces/sidebar-resize.client", () => ({
  SidebarWidthSetting: () => <div data-testid="sidebar-width" />,
}));
vi.mock("@/ui/workspaces/workspace-settings.client", () => ({
  default: ({ devices }: { devices: () => void }) => (
    <button type="button" onClick={devices}>
      open-devices-tab
    </button>
  ),
}));
vi.mock("@/ui/vault-dialog.client", () => ({
  Modal: ({ title, children }: { title: string; children: React.ReactNode }) => (
    <dialog open aria-label={title}>
      {children}
    </dialog>
  ),
}));

import SettingsPanel from "@/ui/settings/settings.client";

let container: HTMLDivElement;
let root: Root | undefined;

beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  vi.clearAllMocks();
  vaultState.phase = "open";
  vaultState.readOnly = false;
  vaultState.personalId = "personal-1";
  vaultState.shareVaultId = null;
  estimateLocalBackupSizeMock.mockResolvedValue(2 * 1024 * 1024);
  backupMock.mockResolvedValue({ text: '{"v":1}', skippedAttachments: 0 });
  deleteLocalDataMock.mockResolvedValue(undefined);
  switchWorkspaceMock.mockImplementation(async (id: string) => {
    vaultState.shareVaultId = id;
  });
});

afterEach(() => {
  flushSync(() => root?.unmount());
  root = undefined;
  container.remove();
});

function setInputValue(input: HTMLInputElement, value: string) {
  Reflect.set(HTMLInputElement.prototype, "value", value, input);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

function requireSelect(): HTMLSelectElement {
  const el = container.querySelector("select");
  if (!el) throw new Error("Select not found");
  return el;
}

function requireInput(): HTMLInputElement {
  const el = container.querySelector("input");
  if (!el) throw new Error("Input not found");
  return el;
}

function findButton(label: string): HTMLButtonElement {
  const btn = Array.from(container.querySelectorAll("button")).find((b) =>
    b.textContent.includes(label),
  );
  if (!btn) throw new Error(`Button not found: ${label}`);
  return btn;
}

it("switches across settings tabs, updates auto-lock, and switches workspace to manage shares", async () => {
  const open = vi.fn();
  const close = vi.fn();
  root = createRoot(container);
  flushSync(() => {
    root?.render(<SettingsPanel initialSection="unknown" close={close} open={open} />);
  });

  // Defaults to security tab
  const select = requireSelect();
  Reflect.set(HTMLSelectElement.prototype, "value", "30", select);
  select.dispatchEvent(new Event("change", { bubbles: true }));
  expect(writeAutoLockMinutesMock).toHaveBeenCalledWith(30);

  // Switch to personal workspace and open shares
  findButton("個人保管庫に切り替えて閲覧リンクを管理").click();
  await vi.waitFor(() => {
    expect(switchWorkspaceMock).toHaveBeenCalledWith("personal-1");
    expect(open).toHaveBeenCalledWith("shares");
  });

  // Workspaces tab -> click open-devices-tab -> switches to devices tab -> review rotation
  findButton("ワークスペース").click();
  await vi.waitFor(() => expect(findButton("open-devices-tab")).toBeTruthy());
  findButton("open-devices-tab").click();
  await vi.waitFor(() => expect(findButton("review-rotation")).toBeTruthy());
  findButton("review-rotation").click();
  expect(open).toHaveBeenCalledWith("rotation");
});

it("handles GeneralSettings backup export (with and without skipped attachments), size estimate states, and local data delete", async () => {
  const open = vi.fn();
  const close = vi.fn();
  const createObjectUrlSpy = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:veylo-backup");
  const revokeObjectUrlSpy = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});

  try {
    // Over-limit estimate
    estimateLocalBackupSizeMock.mockResolvedValueOnce(60 * 1024 * 1024);
    root = createRoot(container);
    flushSync(() => {
      root?.render(<SettingsPanel initialSection="general" close={close} open={open} />);
    });

    await vi.waitFor(() => {
      expect(container.textContent).toContain("約 60.0 MiB");
      expect(container.textContent).toContain("概算で上限超過");
    });

    // Open import & restore panels
    findButton("Markdown・Obsidian・Notionからインポート").click();
    expect(open).toHaveBeenCalledWith("import");
    findButton("バックアップから復元").click();
    expect(open).toHaveBeenCalledWith("restore");

    // Export backup with skipped attachments
    backupMock.mockResolvedValueOnce({ text: '{"v":1}', skippedAttachments: 2 });
    const rkInput = requireInput();
    flushSync(() => {
      setInputValue(rkInput, "MY-RECOVERY-KEY");
    });
    const form = container.querySelector("form");
    flushSync(() => {
      form?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    await vi.waitFor(() => {
      expect(backupMock).toHaveBeenCalledWith("MY-RECOVERY-KEY");
      expect(container.textContent).toContain("一部の添付ファイル（2件）を除き");
    });
    expect(createObjectUrlSpy).toHaveBeenCalled();
    expect(clickSpy).toHaveBeenCalled();

    // Start delete -> cancel -> start delete -> confirm
    findButton("この端末のデータを削除").click();
    await vi.waitFor(() => expect(findButton("キャンセル")).toBeTruthy());
    findButton("キャンセル").click();
    await vi.waitFor(() => expect(findButton("この端末のデータを削除")).toBeTruthy());

    findButton("この端末のデータを削除").click();
    await vi.waitFor(() => expect(findButton("削除を確定")).toBeTruthy());
    findButton("削除を確定").click();
    await vi.waitFor(() => {
      expect(deleteLocalDataMock).toHaveBeenCalled();
      expect(close).toHaveBeenCalled();
    });
  } finally {
    createObjectUrlSpy.mockRestore();
    revokeObjectUrlSpy.mockRestore();
    clickSpy.mockRestore();
  }
});

it("shows fallback message when backup size estimate fails", async () => {
  estimateLocalBackupSizeMock.mockRejectedValueOnce(new Error("storage error"));
  root = createRoot(container);
  flushSync(() => {
    root?.render(<SettingsPanel initialSection="general" close={vi.fn()} open={vi.fn()} />);
  });
  await vi.waitFor(() => {
    expect(container.textContent).toContain("容量を見積もれませんでした");
  });
});

import { useEffect } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import type { AvatarCrop } from "@/application/account/avatar-crop";
import type { AvatarCropSource } from "@/application/account/avatar-image.client";
import type { ProfileSyncStatus } from "@/application/vault-state.client";

const {
  connectMock,
  removeAvatarMock,
  updateAvatarMock,
  updateDisplayNameMock,
  prepareCropSourceMock,
  vaultState,
} = vi.hoisted(() => ({
  connectMock: vi.fn(),
  removeAvatarMock: vi.fn(),
  updateAvatarMock: vi.fn(),
  updateDisplayNameMock: vi.fn(),
  prepareCropSourceMock: vi.fn(),
  vaultState: {
    accountId: "acc-1",
    accountDisplayName: "初期名",
    accountAvatarUrl: undefined as string | undefined,
    profileSyncStatus: undefined as ProfileSyncStatus | undefined,
  },
}));

vi.mock("@/application/vault.client", () => ({
  connect: connectMock,
  removeAccountAvatar: removeAvatarMock,
  updateAccountAvatar: updateAvatarMock,
  updateAccountDisplayName: updateDisplayNameMock,
  useVault: (selector: (state: typeof vaultState) => unknown) => selector(vaultState),
}));

vi.mock("@/application/account/avatar-image.client", () => ({
  prepareAvatarCropSource: prepareCropSourceMock,
}));

let activeConfirm: ((crop: AvatarCrop) => void) | undefined;
function triggerMockConfirm() {
  activeConfirm?.({ zoom: 1.5, offsetX: 0.1, offsetY: -0.1 });
}
function MockAvatarCropDialog({
  onCancel,
  onConfirm,
}: {
  source: AvatarCropSource;
  busy: boolean;
  finalFocus: HTMLElement | null;
  onCancel: () => void;
  onConfirm: (crop: AvatarCrop) => void;
}) {
  useEffect(() => {
    activeConfirm = onConfirm;
    return () => {
      activeConfirm = undefined;
    };
  }, [onConfirm]);
  return (
    <div data-testid="mock-crop-dialog">
      <button type="button" onClick={onCancel}>
        トリミングをキャンセル
      </button>
      <button type="button" onClick={triggerMockConfirm}>
        トリミングを確定
      </button>
    </div>
  );
}
vi.mock("@/ui/devices/avatar-crop-dialog.client", () => ({
  AvatarCropDialog: MockAvatarCropDialog,
}));

import { AccountDisplayNameForm, EnableSync } from "@/ui/devices/account-display-name-form.client";

let container: HTMLDivElement;
let root: Root | undefined;

async function mockPerform<T>(
  work: () => Promise<T>,
  _message?: string | ((result: T) => string),
  onSuccess?: (result: T) => void,
): Promise<void> {
  const result = await work();
  onSuccess?.(result);
}

beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  vi.clearAllMocks();
  vaultState.accountId = "acc-1";
  vaultState.accountDisplayName = "初期名";
  vaultState.accountAvatarUrl = undefined;
  vaultState.profileSyncStatus = undefined;
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
});

afterEach(() => {
  flushSync(() => root?.unmount());
  root = undefined;
  container.remove();
  vi.restoreAllMocks();
});

function findFileInput(): HTMLInputElement {
  const fileInput = container.querySelector<HTMLInputElement>('input[type="file"]');
  if (!fileInput) throw new Error("File input not found");
  return fileInput;
}

function findButton(label: string): HTMLButtonElement {
  const button = [...container.querySelectorAll("button")].find((b) =>
    b.textContent.includes(label),
  );
  if (!button) throw new Error(`Button not found: ${label}`);
  return button;
}

function setInputValue(input: HTMLInputElement, value: string) {
  Reflect.set(HTMLInputElement.prototype, "value", value, input);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

it("shows unsupported display name status and all profile sync status messages", async () => {
  updateDisplayNameMock.mockResolvedValueOnce("unsupported");
  root = createRoot(container);

  const statuses: Array<{ status: ProfileSyncStatus; expected: string }> = [
    {
      status: { state: "syncing", syncedCount: 0, totalCount: 2, failedCount: 0 },
      expected: "共有ワークスペース（2件）へプロフィールを反映しています…",
    },
    {
      status: { state: "synced", syncedCount: 2, totalCount: 2, failedCount: 0 },
      expected: "共有ワークスペース（2件）へプロフィールを反映しました",
    },
    {
      status: { state: "offline", syncedCount: 0, totalCount: 1, failedCount: 0 },
      expected:
        "オフラインのため、共有ワークスペースへのプロフィール反映は再接続後に自動で行われます",
    },
    {
      status: { state: "partial", syncedCount: 1, totalCount: 2, failedCount: 1 },
      expected: "一部の共有ワークスペース（1件）へのプロフィール反映が保留中です",
    },
  ];

  for (const { status, expected } of statuses) {
    vaultState.profileSyncStatus = status;
    flushSync(() => root?.render(<AccountDisplayNameForm disabled={false} />));
    expect(container.textContent).toContain(expected);
  }

  const form = container.querySelector("form");
  form?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  await expect
    .poll(() => container.textContent)
    .toContain("このブラウザでは既存パスキーへの自動反映に未対応です");
});

it("handles avatar file pick, crop cancel, crop confirm, and avatar removal", async () => {
  const file = new File(["img"], "avatar.png", { type: "image/png" });
  const cropSource: AvatarCropSource = {
    file,
    previewUrl: "blob:preview-1",
    width: 256,
    height: 256,
  };
  prepareCropSourceMock.mockResolvedValue(cropSource);
  updateAvatarMock.mockResolvedValue(undefined);
  removeAvatarMock.mockResolvedValue(undefined);
  vaultState.accountAvatarUrl = "blob:current-avatar";

  root = createRoot(container);
  flushSync(() => root?.render(<AccountDisplayNameForm disabled={false} />));

  const fileInput = findFileInput();
  const clickSpy = vi.spyOn(fileInput, "click");
  findButton("アバターを変更").click();
  expect(clickSpy).toHaveBeenCalledTimes(1);

  // Trigger file change with a file -> opens crop dialog
  const dt = new DataTransfer();
  dt.items.add(file);
  Object.defineProperty(fileInput, "files", { value: dt.files, configurable: true });
  fileInput.dispatchEvent(new Event("change", { bubbles: true }));
  await expect
    .poll(() => container.querySelector('[data-testid="mock-crop-dialog"]'))
    .not.toBeNull();

  // Cancel crop closes dialog
  findButton("トリミングをキャンセル").click();
  await expect.poll(() => container.querySelector('[data-testid="mock-crop-dialog"]')).toBeNull();

  // Re-open and confirm crop -> calls updateAccountAvatar
  fileInput.dispatchEvent(new Event("change", { bubbles: true }));
  await expect
    .poll(() => container.querySelector('[data-testid="mock-crop-dialog"]'))
    .not.toBeNull();
  findButton("トリミングを確定").click();
  await expect.poll(() => container.textContent).toContain("アバターを更新しました");
  expect(updateAvatarMock).toHaveBeenCalledWith(file, { zoom: 1.5, offsetX: 0.1, offsetY: -0.1 });

  // Remove avatar -> calls removeAccountAvatar
  findButton("アバターを削除").click();
  await expect.poll(() => container.textContent).toContain("アバターを削除しました");
  expect(removeAvatarMock).toHaveBeenCalledTimes(1);
});

it("submits EnableSync with recovery key and optional display name and clears inputs", async () => {
  connectMock.mockResolvedValueOnce(undefined);
  root = createRoot(container);
  flushSync(() => root?.render(<EnableSync busy={false} perform={mockPerform} />));

  const inputs = container.querySelectorAll<HTMLInputElement>("input");
  expect(inputs.length).toBeGreaterThanOrEqual(2);
  setInputValue(inputs[0], "RECOVERY-KEY-123");
  setInputValue(inputs[1], "  仕事用  ");

  const form = container.querySelector("form");
  form?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));

  await expect
    .poll(() => connectMock)
    .toHaveBeenCalledWith("register", "RECOVERY-KEY-123", undefined, "仕事用");
  await expect.poll(() => inputs[0].value).toBe("");
  expect(inputs[1].value).toBe("");
});

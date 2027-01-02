import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vite-plus/test";
import type * as VaultClient from "@/application/vault.client";
import type * as Shared from "@veylo/shared";
import { requireValue } from "@veylo/shared";
import {
  RevocationRotationNotice,
  RevocationRotationPanel,
  RotationSettings,
} from "./rotation-settings.client";

type MockVaultState = {
  session: { approved: boolean; userId: string; deviceId: string; hasRecoveryKey: boolean } | null;
  bundle: {
    id: string;
    vaults: Array<{ id: string; kind: string }>;
    passkeyAccess?: { recoveryVersion: number };
  } | null;
  approvalRequest: unknown;
  revocationRotation: { userId: string; deviceId: string; notesKeyVersion?: number } | null;
  workspaces: Array<{
    id: string;
    name: string;
    ownerId: string;
    access?: { keyVersion: number };
  }>;
};

const fixture = vi.hoisted(() => ({
  state: {
    session: { approved: true, userId: "u1", deviceId: "d1", hasRecoveryKey: true },
    bundle: {
      id: "u1",
      vaults: [{ id: "v-notes", kind: "notes" }],
      passkeyAccess: { recoveryVersion: 2 },
    },
    approvalRequest: null,
    revocationRotation: null,
    workspaces: [],
  } as MockVaultState,
  cloudAccount: true,
  activeStore: { id: "store-1" },
  exchangeMigration: vi.fn(),
  generateRecoveryKey: vi.fn(() => "NEW-REC-KEY"),
  rotate: vi.fn(),
  rotationRecipients: vi.fn(),
  switchWorkspace: vi.fn(),
}));

vi.mock("@veylo/shared", async (importOriginal) => {
  const actual = await importOriginal<typeof Shared>();
  return {
    ...actual,
    PQ_REVIEW: true,
  };
});

vi.mock("@/application/devices/device-rotation.client", () => ({
  exchangeMigration: fixture.exchangeMigration,
}));

vi.mock("@/application/vault.client", async (importOriginal) => {
  const actual = await importOriginal<typeof VaultClient>();
  return {
    ...actual,
    activeStore: () => fixture.activeStore,
    useVault: Object.assign((select: (state: MockVaultState) => unknown) => select(fixture.state), {
      getState: () => fixture.state,
    }),
    isCloudAccount: () => fixture.cloudAccount,
    generateRecoveryKey: fixture.generateRecoveryKey,
    rotate: fixture.rotate,
    rotationRecipients: fixture.rotationRecipients,
    switchWorkspace: fixture.switchWorkspace,
  };
});

const immediatePerform = async <T,>(
  action: () => Promise<T>,
  _message?: string | ((value: T) => string),
  onSuccess?: (value: T) => void,
) => {
  const result = await action();
  onSuccess?.(result);
};

function setInputValue(input: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto =
    input instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype;
  Reflect.set(proto, "value", value, input);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

function findButton(root: ParentNode, label: string) {
  return requireValue(
    [...root.querySelectorAll("button")].find((b) => b.textContent.includes(label)),
  );
}

afterEach(() => {
  fixture.state = {
    session: { approved: true, userId: "u1", deviceId: "d1", hasRecoveryKey: true },
    bundle: {
      id: "u1",
      vaults: [{ id: "v-notes", kind: "notes" }],
      passkeyAccess: { recoveryVersion: 2 },
    },
    approvalRequest: null,
    revocationRotation: null,
    workspaces: [],
  };
  fixture.cloudAccount = true;
  fixture.exchangeMigration.mockReset();
  fixture.rotate.mockReset();
  fixture.rotationRecipients.mockReset();
  fixture.switchWorkspace.mockReset();
});

it("shows RevocationRotationNotice and RevocationRotationPanel for personal and workspace follow-up rotations", async () => {
  fixture.switchWorkspace.mockResolvedValue(undefined);
  const onReview = vi.fn();
  const open = vi.fn();
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    // Hidden when no revocationRotation
    flushSync(() => root.render(<RevocationRotationNotice onReview={onReview} />));
    expect(host.innerHTML).toBe("");

    // Personal rotation pending
    fixture.state.revocationRotation = { userId: "u1", deviceId: "d1" };
    flushSync(() => root.render(<RevocationRotationNotice onReview={onReview} />));
    expect(host.textContent).toContain("端末を失効しました");
    flushSync(() => findButton(host, "鍵の更新を確認").click());
    expect(onReview).toHaveBeenCalledTimes(1);

    // Workspace rotation follow-up
    fixture.state.revocationRotation = { userId: "u1", deviceId: "d1", notesKeyVersion: 3 };
    fixture.state.workspaces = [
      { id: "ws-1", name: "設計チーム", ownerId: "u1", access: { keyVersion: 2 } },
      { id: "ws-2", name: "完了済み", ownerId: "u1", access: { keyVersion: 3 } },
    ];
    flushSync(() => root.render(<RevocationRotationNotice onReview={onReview} />));
    expect(host.textContent).toContain("個人保管庫の鍵を更新しました");

    flushSync(() => root.render(<RevocationRotationPanel close={vi.fn()} open={open} />));
    expect(document.body.textContent).toContain("設計チーム");
    expect(document.body.textContent).not.toContain("完了済み");
    flushSync(() => findButton(document.body, "設計チーム").click());
    await vi.waitFor(() => {
      expect(fixture.switchWorkspace).toHaveBeenCalledExactlyOnceWith("ws-1");
      expect(open).toHaveBeenCalledExactlyOnceWith("workspaces");
    });

    // Empty workspace follow-up message
    fixture.state.workspaces = [];
    flushSync(() => root.render(<RevocationRotationPanel close={vi.fn()} open={open} />));
    expect(document.body.textContent).toContain("更新が必要なワークスペースはありません");
  } finally {
    root.unmount();
    host.remove();
  }
});

it("handles multi-device migration code start, reply, and collect", async () => {
  fixture.exchangeMigration
    .mockResolvedValueOnce("START-CODE")
    .mockResolvedValueOnce("REPLY-CODE")
    .mockResolvedValueOnce("COLLECTED");

  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    flushSync(() => root.render(<RotationSettings busy={false} perform={immediatePerform} />));
    const details = requireValue(host.querySelector("details"));
    details.open = true;

    flushSync(() => findButton(host, "開始コードを作成").click());
    await vi.waitFor(() => {
      const out = host.querySelector<HTMLTextAreaElement>('textarea[aria-label="渡す移行コード"]');
      expect(out?.value).toBe("START-CODE");
    });
    const outArea = requireValue(
      host.querySelector<HTMLTextAreaElement>('textarea[aria-label="渡す移行コード"]'),
    );
    const selectSpy = vi.spyOn(outArea, "select");
    flushSync(() => outArea.focus());
    expect(selectSpy).toHaveBeenCalledTimes(1);

    const inArea = requireValue(
      host.querySelector<HTMLTextAreaElement>('textarea[aria-label="受け取った移行コード"]'),
    );
    flushSync(() => setInputValue(inArea, "IN-START"));
    flushSync(() => findButton(host, "開始コードから返信を作成").click());
    await vi.waitFor(() => {
      expect(fixture.exchangeMigration).toHaveBeenCalledWith(
        fixture.activeStore,
        "reply",
        "IN-START",
      );
      expect(outArea.value).toBe("REPLY-CODE");
    });

    flushSync(() => setInputValue(inArea, "IN-REPLY"));
    flushSync(() => findButton(host, "返信コードを読み取る").click());
    await vi.waitFor(() => {
      expect(fixture.exchangeMigration).toHaveBeenCalledWith(
        fixture.activeStore,
        "collect",
        "IN-REPLY",
      );
    });
  } finally {
    root.unmount();
    host.remove();
  }
});

it("reviews recipients, supports recovery key replacement, and submits key rotation", async () => {
  const confirmation = {
    deviceId: "d1",
    recipients: [{ id: "d1", keyFingerprint: "A".repeat(43) }],
    migration: true,
    migrationWorkspaces: ["ws-1"],
  };
  fixture.rotationRecipients.mockResolvedValue(confirmation);
  fixture.rotate.mockResolvedValue(undefined);

  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    flushSync(() => root.render(<RotationSettings busy={false} perform={immediatePerform} />));

    // Review recipients for cloud account
    flushSync(() => findButton(host, "配布先を確認").click());
    await vi.waitFor(() => {
      expect(host.textContent).toContain("この端末 · ");
      expect(host.textContent).toContain("所有する共有先 1 件");
    });

    // Start and cancel recovery key replacement, then re-open, test mismatch notice, match, and submit
    flushSync(() => findButton(host, "復旧キーも再発行する").click());
    expect(host.querySelector('[data-testid="new-recovery-key"]')?.textContent).toBe("NEW-REC-KEY");
    flushSync(() => findButton(host, "再発行を取り消す").click());
    expect(host.querySelector('[data-testid="new-recovery-key"]')).toBeNull();

    flushSync(() => findButton(host, "復旧キーも再発行する").click());
    expect(host.querySelector('[data-testid="new-recovery-key"]')?.textContent).toBe("NEW-REC-KEY");

    const inputs = host.querySelectorAll<HTMLInputElement>("input");
    flushSync(() => {
      setInputValue(inputs[0], "OLD-KEY");
      setInputValue(inputs[1], "WRONG-KEY");
    });
    expect(host.textContent).toContain("新しい復旧キーが一致しません");

    flushSync(() => {
      setInputValue(inputs[1], "NEW-REC-KEY");
    });
    flushSync(() => findButton(host, "復旧キーを再発行して鍵を更新").click());
    await vi.waitFor(() => {
      expect(fixture.rotate).toHaveBeenCalledWith(
        "v-notes",
        { recoveryKey: "OLD-KEY", nextRecoveryKey: "NEW-REC-KEY" },
        confirmation,
      );
    });
  } finally {
    root.unmount();
    host.remove();
  }
});

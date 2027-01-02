import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { requireValue, type Workspace, type WorkspaceMember } from "@veylo/shared";
import {
  LegacyWorkspaceStopSharing,
  WorkspaceDeviceVerification,
  WorkspaceKeyRotation,
} from "./workspace-key-settings.client";

const fixture = vi.hoisted(() => ({
  departedWorkspaceMembers: vi.fn<() => Promise<Array<{ membershipId: string; userId: string }>>>(),
  previewWorkspaceRosterChange: vi.fn(),
  removeWorkspaceMembers: vi.fn(),
  rotateWorkspaceKeys: vi.fn(),
  stopSharing: vi.fn(),
  verifyWorkspaceDeviceCode: vi.fn(),
  workspaceVerificationCode: vi.fn<() => Promise<string>>(),
}));

vi.mock("@/application/vault.client", () => ({
  departedWorkspaceMembers: fixture.departedWorkspaceMembers,
  previewWorkspaceRosterChange: fixture.previewWorkspaceRosterChange,
  removeWorkspaceMembers: fixture.removeWorkspaceMembers,
  rotateWorkspaceKeys: fixture.rotateWorkspaceKeys,
  stopSharing: fixture.stopSharing,
  verifyWorkspaceDeviceCode: fixture.verifyWorkspaceDeviceCode,
  workspaceVerificationCode: fixture.workspaceVerificationCode,
}));

const immediatePerform = async <T,>(
  action: () => Promise<T>,
  _message?: string | ((value: T) => string),
  onSuccess?: (value: T) => void,
) => {
  const result = await action();
  onSuccess?.(result);
};

function setTextareaValue(el: HTMLTextAreaElement, value: string) {
  Reflect.set(HTMLTextAreaElement.prototype, "value", value, el);
  el.dispatchEvent(new Event("input", { bubbles: true }));
}

function findButton(root: ParentNode, label: string) {
  return requireValue(
    [...root.querySelectorAll("button")].find((b) => b.textContent.includes(label)),
  );
}

const sampleWorkspace: Workspace = {
  id: "ws-1",
  ownerId: "owner-1",
  role: "editor",
  metadata: null,
};

const sampleRoster = {
  members: [{ membershipId: "m1", userId: "u1", role: "editor" as const }],
  recipients: [
    {
      membershipId: "m1",
      userId: "u1",
      role: "editor" as const,
      deviceId: "d1",
      keyFingerprint: "FP-1",
      signPublicKey: "A",
      encryptPublicKey: "B",
    },
  ],
};

afterEach(() => {
  fixture.departedWorkspaceMembers.mockReset();
  fixture.previewWorkspaceRosterChange.mockReset();
  fixture.removeWorkspaceMembers.mockReset();
  fixture.rotateWorkspaceKeys.mockReset();
  fixture.stopSharing.mockReset();
  fixture.verifyWorkspaceDeviceCode.mockReset();
  fixture.workspaceVerificationCode.mockReset();
});

it("shows own verification code, switches peer, and verifies a peer code", async () => {
  fixture.workspaceVerificationCode.mockResolvedValue("OWN-CODE");
  fixture.verifyWorkspaceDeviceCode.mockResolvedValue(undefined);

  const members: WorkspaceMember[] = [{ id: "m1", userId: "member-2", role: "editor" }];

  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    flushSync(() =>
      root.render(
        <WorkspaceDeviceVerification
          workspace={sampleWorkspace}
          owner
          members={members}
          busy={false}
          perform={immediatePerform}
        />,
      ),
    );
    flushSync(() => findButton(host, "この端末の照合コードを表示").click());
    await vi.waitFor(() => {
      expect(host.querySelector<HTMLTextAreaElement>("textarea[readonly]")?.value).toBe("OWN-CODE");
    });

    const select = requireValue(host.querySelector<HTMLSelectElement>("select"));
    Reflect.set(HTMLSelectElement.prototype, "value", "member-2", select);
    flushSync(() => select.dispatchEvent(new Event("change", { bubbles: true })));

    const codeInput = requireValue(
      host.querySelector<HTMLTextAreaElement>("textarea:not([readonly])"),
    );
    flushSync(() => setTextareaValue(codeInput, "PEER-CODE"));
    flushSync(() => findButton(host, "端末を照合").click());
    await vi.waitFor(() => {
      expect(fixture.verifyWorkspaceDeviceCode).toHaveBeenCalledExactlyOnceWith(
        "ws-1",
        "member-2",
        "PEER-CODE",
      );
    });
  } finally {
    root.unmount();
    host.remove();
  }
});

it("handles keep/remove/stop rotations, initial preview, departure recovery, roster change, and legacy stop", async () => {
  const reload = vi.fn(async () => {});
  const selected: WorkspaceMember[] = [{ id: "m1", userId: "member-1", role: "editor" }];
  const previewResult = {
    previous: sampleRoster,
    approval: { roster: sampleRoster, removedIds: ["m2"] },
  };
  fixture.previewWorkspaceRosterChange.mockResolvedValue(previewResult);
  fixture.rotateWorkspaceKeys.mockResolvedValue(undefined);
  fixture.removeWorkspaceMembers.mockResolvedValue(undefined);
  fixture.stopSharing.mockResolvedValue(undefined);
  fixture.departedWorkspaceMembers
    .mockResolvedValueOnce([])
    .mockResolvedValueOnce([{ membershipId: "m-old", userId: "u-old" }]);

  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    flushSync(() =>
      root.render(
        <WorkspaceKeyRotation
          workspaceId="ws-1"
          connected
          selected={selected}
          reload={reload}
          allowStop
          rotationPending
          busy={false}
          perform={immediatePerform}
        />,
      ),
    );

    // Departure recovery: empty -> cancel -> non-empty -> apply
    flushSync(() => findButton(host, "脱退済みの参加資格を確認").click());
    await vi.waitFor(() => {
      expect(host.textContent).toContain("確認できる脱退済みの参加資格はありません");
    });
    flushSync(() => findButton(host, "キャンセル").click());
    flushSync(() => findButton(host, "脱退済みの参加資格を確認").click());
    await vi.waitFor(() => {
      expect(host.textContent).toContain("u-old · m-old");
    });
    flushSync(() => findButton(host, "パスキーで確認して除外・鍵更新").click());
    await vi.waitFor(() => {
      expect(fixture.removeWorkspaceMembers).toHaveBeenCalledWith("ws-1", ["m-old"], undefined);
      expect(host.textContent).not.toContain("u-old · m-old");
    });

    // Roster change preview & apply
    flushSync(() => findButton(host, "参加資格・端末の変更を確認").click());
    await vi.waitFor(() => {
      expect(host.textContent).toContain("変更前");
      expect(host.textContent).toContain("変更後");
    });
    flushSync(() => findButton(host, "パスキーで変更を承認して鍵を更新").click());
    await vi.waitFor(() => {
      expect(fixture.rotateWorkspaceKeys).toHaveBeenCalledWith(
        "ws-1",
        previewResult.approval,
        undefined,
      );
      expect(host.textContent).not.toContain("変更前");
    });

    // Keep, Remove, Stop, and Escape cancellation
    flushSync(() => findButton(host, "メンバーを維持して鍵を更新").click());
    flushSync(() => findButton(host, "パスキーで確認して鍵を更新").click());
    await vi.waitFor(() => {
      expect(fixture.rotateWorkspaceKeys).toHaveBeenCalledWith("ws-1", undefined, undefined);
      expect(host.textContent).not.toContain("未使用の招待は無効になります");
    });

    flushSync(() => findButton(host, "選択したメンバーを削除").click());
    expect(host.textContent).toContain("アクセスを失うアカウント member-1");
    flushSync(() => findButton(host, "パスキーで確認して鍵を更新").click());
    await vi.waitFor(() => {
      expect(fixture.removeWorkspaceMembers).toHaveBeenCalledWith("ws-1", ["m1"], undefined);
      expect(host.textContent).not.toContain("アクセスを失うアカウント member-1");
    });

    flushSync(() => findButton(host, "全員への共有を停止して鍵を更新").click());
    expect(host.textContent).toContain("自分以外の全メンバーがアクセスを失います");
    const cancelBtn = findButton(host, "キャンセル");
    flushSync(() =>
      cancelBtn.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })),
    );
    expect(host.textContent).not.toContain("自分以外の全メンバーがアクセスを失います");

    flushSync(() => findButton(host, "全員への共有を停止して鍵を更新").click());
    flushSync(() => findButton(host, "パスキーで確認して鍵を更新").click());
    await vi.waitFor(() => {
      expect(fixture.stopSharing).toHaveBeenCalledWith(undefined);
      expect(host.textContent).not.toContain("自分以外の全メンバーがアクセスを失います");
    });

    // Initial preview path when allowStop is false
    flushSync(() =>
      root.render(
        <WorkspaceKeyRotation
          workspaceId="ws-1"
          connected
          selected={selected}
          reload={reload}
          allowStop={false}
          busy={false}
          perform={immediatePerform}
        />,
      ),
    );
    flushSync(() => findButton(host, "選択したメンバーを削除").click());
    flushSync(() => findButton(host, "配布先を確認").click());
    await vi.waitFor(() => {
      expect(host.textContent).toContain("初回配布先");
      expect(host.textContent).toContain("除外する参加ID: m2");
    });

    // Legacy stop sharing component
    const revoke = vi.fn();
    flushSync(() =>
      root.render(<LegacyWorkspaceStopSharing busy={false} connected revoke={revoke} />),
    );
    flushSync(() => findButton(host, "全員への共有を停止して鍵を更新").click());
    expect(revoke).toHaveBeenCalledTimes(1);
  } finally {
    root.unmount();
    host.remove();
  }
});

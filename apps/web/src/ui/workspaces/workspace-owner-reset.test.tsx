import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { requireValue, type Workspace } from "@veylo/shared";
import { WorkspaceOwnerReset } from "./workspace-owner-reset.client";

const fixture = vi.hoisted(() => ({
  code: vi.fn<(id: string) => Promise<string>>(),
  restore: vi.fn<(id: string, digest: string, secret: string) => Promise<void>>(),
}));

vi.mock("@/application/vault.client", () => ({
  ownerRecoveryActions: {
    code: fixture.code,
    restore: fixture.restore,
  },
}));

function setInputValue(input: HTMLInputElement, value: string) {
  Reflect.set(HTMLInputElement.prototype, "value", value, input);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

function makeWorkspace(overrides: Partial<Workspace> = {}): Workspace {
  return {
    id: "ws-1",
    ownerId: "u-1",
    role: "editor",
    keyPending: false,
    rotationPending: false,
    metadata: null,
    ...overrides,
  };
}

const immediatePerform = async <T,>(
  action: () => Promise<T>,
  _message?: string | ((value: T) => string),
  onSuccess?: (value: T) => void,
) => {
  const result = await action();
  onSuccess?.(result);
};

afterEach(() => {
  fixture.code.mockReset();
  fixture.restore.mockReset();
});

it("displays the verification digest when workspace key is active", async () => {
  fixture.code.mockResolvedValue("ABCD-1234");
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    flushSync(() =>
      root.render(
        <WorkspaceOwnerReset
          workspace={makeWorkspace({ keyPending: false })}
          owner
          busy={false}
          perform={immediatePerform}
        />,
      ),
    );
    const showBtn = requireValue(
      [...host.querySelectorAll("button")].find((b) => b.textContent === "復旧照合コードを表示"),
    );
    flushSync(() => showBtn.click());
    await vi.waitFor(() => {
      const input = host.querySelector<HTMLInputElement>("input[readonly]");
      expect(input?.value).toBe("ABCD-1234");
    });
    expect(fixture.code).toHaveBeenCalledExactlyOnceWith("ws-1");
  } finally {
    root.unmount();
    host.remove();
  }
});

it("returns null for non-owners or non-rotationPending states and restores when owner submits digest and key", async () => {
  fixture.restore.mockResolvedValue();
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    flushSync(() =>
      root.render(
        <WorkspaceOwnerReset
          workspace={makeWorkspace({ keyPending: true, rotationPending: true })}
          owner={false}
          busy={false}
          perform={immediatePerform}
        />,
      ),
    );
    expect(host.innerHTML).toBe("");

    flushSync(() =>
      root.render(
        <WorkspaceOwnerReset
          workspace={makeWorkspace({ keyPending: true, rotationPending: true })}
          owner
          busy={false}
          perform={immediatePerform}
        />,
      ),
    );
    const inputs = host.querySelectorAll<HTMLInputElement>("input");
    const submitBtn = requireValue(
      [...host.querySelectorAll("button")].find(
        (b) => b.textContent === "パスキーで確認して共有停止・復旧",
      ),
    );
    expect(submitBtn.disabled).toBe(true);

    flushSync(() => {
      setInputValue(inputs[0], "  DIGEST-99  ");
      setInputValue(inputs[1], "  SECRET-KEY  ");
    });
    expect(submitBtn.disabled).toBe(false);

    flushSync(() => submitBtn.click());
    await vi.waitFor(() => {
      expect(fixture.restore).toHaveBeenCalledExactlyOnceWith("ws-1", "DIGEST-99", "SECRET-KEY");
    });
    expect(inputs[1].value).toBe("");
  } finally {
    root.unmount();
    host.remove();
  }
});

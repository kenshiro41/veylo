import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { requireValue } from "@veylo/shared";
import { WorkspaceAdmissionPanel } from "./workspace-admission.client";

const fixture = vi.hoisted(() => ({
  invite:
    vi.fn<(workspaceId: string, role: string) => Promise<{ offer: unknown; responses: string }>>(),
  respond: vi.fn<(code: string) => Promise<string>>(),
  approve: vi.fn<(offer: string, responses: string, recoveryKey?: string) => Promise<void>>(),
}));

vi.mock("@/application/vault.client", () => ({
  workspaceAdmissionActions: {
    invite: fixture.invite,
    respond: fixture.respond,
    approve: fixture.approve,
  },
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

const fp = (ch: string) => ch.repeat(42) + "A";

function makeOffer() {
  return {
    workspaceId: crypto.randomUUID(),
    previousCheckpointDigest: fp("B"),
    ownerId: crypto.randomUUID(),
    ownerDeviceId: crypto.randomUUID(),
    ownerKeyFingerprint: fp("C"),
    role: "editor" as const,
    requestId: crypto.randomUUID(),
    nonce: crypto.randomUUID(),
    expiresAt: Date.now() + 600_000,
  };
}

function makeAdmissionResponse(offer: ReturnType<typeof makeOffer>) {
  return {
    offer,
    recipient: {
      membershipId: crypto.randomUUID(),
      userId: crypto.randomUUID(),
      role: "editor" as const,
      deviceId: crypto.randomUUID(),
      keyFingerprint: fp("D"),
      signPublicKey: "A".repeat(40),
      encryptPublicKey: "E".repeat(40),
    },
    signature: "F".repeat(86),
  };
}

function findButton(root: ParentNode, label: string) {
  return requireValue(
    [...root.querySelectorAll("button")].find((b) => b.textContent.includes(label)),
  );
}

afterEach(() => {
  fixture.invite.mockReset();
  fixture.respond.mockReset();
  fixture.approve.mockReset();
});

it("lets a recipient inspect an offer and sign an admission response", async () => {
  const offer = makeOffer();
  fixture.respond.mockResolvedValue('{"signed":true}');
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    flushSync(() =>
      root.render(<WorkspaceAdmissionPanel busy={false} perform={immediatePerform} />),
    );
    expect(host.textContent).toContain("端末別の招待に応答");

    const input = requireValue(host.querySelector<HTMLTextAreaElement>("textarea"));
    flushSync(() => setTextareaValue(input, "not-json"));
    expect(host.textContent).toContain("コードの形式を確認してください");

    flushSync(() => setTextareaValue(input, JSON.stringify(offer)));
    expect(host.textContent).toContain(`ワークスペース ${offer.workspaceId}`);
    expect(host.textContent).toContain(`相手 ${offer.ownerId}`);

    flushSync(() => findButton(host, "所有者を照合して参加要求に署名").click());
    await vi.waitFor(() => {
      const outputs = host.querySelectorAll<HTMLTextAreaElement>("textarea[readonly]");
      expect(outputs[0]?.value).toBe('{"signed":true}');
    });
    expect(fixture.respond).toHaveBeenCalledExactlyOnceWith(JSON.stringify(offer));
  } finally {
    root.unmount();
    host.remove();
  }
});

it("lets an owner issue an invite, change role, inspect recipient responses, and approve admission", async () => {
  const offer = makeOffer();
  const response = makeAdmissionResponse(offer);
  const responseText = JSON.stringify(response);
  fixture.invite
    .mockResolvedValueOnce({ offer, responses: "" })
    .mockResolvedValueOnce({ offer, responses: responseText });
  fixture.approve.mockResolvedValue();
  const refresh = vi.fn(async () => {});

  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    flushSync(() =>
      root.render(
        <WorkspaceAdmissionPanel
          workspaceId={offer.workspaceId}
          busy={false}
          perform={immediatePerform}
          refresh={refresh}
        />,
      ),
    );
    const select = requireValue(host.querySelector<HTMLSelectElement>("select"));
    Reflect.set(HTMLSelectElement.prototype, "value", "editor", select);
    flushSync(() => select.dispatchEvent(new Event("change", { bubbles: true })));

    flushSync(() => findButton(host, "招待コードを発行").click());
    await vi.waitFor(() => {
      expect(fixture.invite).toHaveBeenCalledWith(offer.workspaceId, "editor");
      expect(host.querySelectorAll("textarea")).toHaveLength(2);
    });

    const responseInput = host.querySelectorAll<HTMLTextAreaElement>("textarea")[1];
    flushSync(() => setTextareaValue(responseInput, responseText));
    expect(host.textContent).toContain(`相手 ${response.recipient.userId}`);

    flushSync(() => findButton(host, "本人を照合して参加と履歴共有を承認").click());
    await vi.waitFor(() => {
      expect(fixture.approve).toHaveBeenCalledExactlyOnceWith(
        JSON.stringify(offer),
        responseText,
        undefined,
      );
      expect(refresh).toHaveBeenCalledTimes(1);
    });

    // Pending rotation retry path
    flushSync(() =>
      root.render(
        <WorkspaceAdmissionPanel
          workspaceId={offer.workspaceId}
          rotationPending
          busy={false}
          perform={immediatePerform}
          refresh={refresh}
        />,
      ),
    );
    flushSync(() => findButton(host, "未確定の参加承認を確認").click());
    await vi.waitFor(() => {
      expect(host.textContent).toContain("前回の承認結果が未確認です");
    });
  } finally {
    root.unmount();
    host.remove();
  }
});

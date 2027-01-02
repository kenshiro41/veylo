import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vite-plus/test";
import type * as VaultClient from "@/application/vault.client";
import { requireValue } from "@veylo/shared";
import RestoreDialog from "./restore.client";

const fixture = vi.hoisted(() => ({
  restore: vi.fn<(text: string, recoveryKey: string) => Promise<void>>(),
}));

vi.mock("@/application/vault.client", async (importOriginal) => {
  const actual = await importOriginal<typeof VaultClient>();
  return { ...actual, restore: fixture.restore };
});

function setInputValue(input: HTMLInputElement, value: string) {
  Reflect.set(HTMLInputElement.prototype, "value", value, input);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

afterEach(() => {
  fixture.restore.mockReset();
});

it("reads the selected backup file and recovery key, restores, and closes the dialog", async () => {
  fixture.restore.mockResolvedValue();
  const close = vi.fn();
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    flushSync(() => root.render(<RestoreDialog close={close} />));
    const fileInput = requireValue(
      document.body.querySelector<HTMLInputElement>('input[type="file"]'),
    );
    const keyInput = requireValue(
      document.body.querySelector<HTMLInputElement>('input:not([type="file"])'),
    );

    const dt = new DataTransfer();
    dt.items.add(new File(['{"v":1}'], "backup.veylo", { type: "application/json" }));
    Object.defineProperty(fileInput, "files", { configurable: true, value: dt.files });
    flushSync(() => {
      fileInput.dispatchEvent(new Event("change", { bubbles: true }));
      setInputValue(keyInput, "MY-RECOVERY-KEY");
    });

    const form = requireValue(document.body.querySelector("form"));
    flushSync(() => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    await vi.waitFor(() => {
      expect(fixture.restore).toHaveBeenCalledExactlyOnceWith('{"v":1}', "MY-RECOVERY-KEY");
      expect(close).toHaveBeenCalledTimes(1);
    });
  } finally {
    root.unmount();
    host.remove();
  }
});

it("reports an error when submitting without a selected file", async () => {
  const close = vi.fn();
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    flushSync(() => root.render(<RestoreDialog close={close} />));
    const form = requireValue(document.body.querySelector("form"));
    flushSync(() => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    await vi.waitFor(() => {
      expect(fixture.restore).not.toHaveBeenCalled();
      expect(close).not.toHaveBeenCalled();
    });
  } finally {
    root.unmount();
    host.remove();
  }
});

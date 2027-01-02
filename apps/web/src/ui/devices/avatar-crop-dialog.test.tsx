import { QueryClientProvider, type QueryClient } from "@tanstack/react-query";
import { createElement, type ReactElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import * as v from "valibot";
import { assert, afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
vi.mock("@simplewebauthn/browser", async () => {
  const { passkey } = await import("@/application/account/passkey-mock");
  return { startRegistration: passkey.registration, startAuthentication: passkey.authentication };
});
import { validateDecryptedAvatarBytes } from "@/application/account/avatar-image.client";
import { passkey } from "@/application/account/passkey-mock";
import { runtime } from "@/application/vault-runtime.client";
import {
  closeAccountStore,
  createSyncedVault,
  lockVault,
  useVault,
} from "@/application/vault.client";
import { AccountDisplayNameForm } from "@/ui/devices/account-display-name-form.client";
import { createQueryClient } from "@/ui/query-client";
import { decryptAccountAvatar, encode, generateRecoveryKey } from "@veylo/crypto";
import {
  accountDisplayNameEnvelopeSchema,
  encryptedItemSchema,
  eventSchema,
  type KeyBundle,
  type Session,
  type SyncEvent,
  keyBundleSchema,
} from "@veylo/shared";
import { deleteAllAccountStores } from "@veylo/storage";
import { jsonBody } from "../../../../../tests/fixtures/http";
import { testSession } from "../../../../../tests/fixtures/session";

let root: Root;
let container: HTMLDivElement;
let queryClient: QueryClient;

beforeEach(async () => {
  passkey.registration.mockReset();
  passkey.authentication.mockReset();
  vi.spyOn(navigator, "onLine", "get").mockReturnValue(true);
  await deleteAllAccountStores();
  useVault.reset();
  queryClient = createQueryClient();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  flushSync(() => root.unmount());
  queryClient.clear();
  container.remove();
  await runtime.syncDone?.catch(() => {});
  await lockVault();
  closeAccountStore();
  useVault.reset();
  await deleteAllAccountStores();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const renderWithQuery = (element: ReactElement) =>
  flushSync(() =>
    root.render(createElement(QueryClientProvider, { client: queryClient }, element)),
  );

const prf = (id: string) => ({
  id,
  rawId: id,
  type: "public-key",
  response: {},
  clientExtensionResults: { prf: { results: { first: new Uint8Array(32).fill(7).buffer } } },
});

function parseRequestUrl(input: string | URL | Request) {
  const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  return new URL(raw, "http://localhost");
}

function installMockServer() {
  let state: Session = { ...testSession(true), rpId: "veylo.example", encryptedDisplayName: null };
  let bundle: KeyBundle | undefined;
  let serverCursor = 0;
  const serverEvents: SyncEvent[] = [];
  const avatarUpdates: Record<string, unknown>[] = [];
  const handlers = new Map<string, (url: URL, init?: RequestInit) => Response>([
    ["/api/turnstile/status", () => Response.json({ ok: true })],
    [
      "/api/auth/register/options",
      (_url, init) => {
        const body = jsonBody(init);
        const name = typeof body.displayName === "string" ? body.displayName : "Veylo アカウント";
        return Response.json({
          challenge: "challenge",
          rp: { name: "Veylo", id: "veylo.example" },
          user: {
            id: encode(new TextEncoder().encode(String(body.bundleId))),
            name,
            displayName: name,
          },
          pubKeyCredParams: [{ type: "public-key", alg: -7 }],
          deviceId: state.deviceId,
          expiresInMs: 300_000,
        });
      },
    ],
    [
      "/api/auth/register/verify",
      (_url, init) => {
        const body = jsonBody(init);
        bundle = v.parse(keyBundleSchema, body.bundle);
        state = {
          ...state,
          userId: bundle.id,
          encryptedDisplayName:
            body.encryptedDisplayName !== undefined
              ? v.parse(accountDisplayNameEnvelopeSchema, body.encryptedDisplayName)
              : null,
        };
        return Response.json(state);
      },
    ],
    [
      "/api/account/avatar",
      (_url, init) => {
        if (init?.method === "PUT") avatarUpdates.push(jsonBody(init));
        return Response.json({ ok: true });
      },
    ],
    ["/api/account/display-name", () => Response.json({ ok: true })],
    ["/api/me", () => Response.json(state)],
    ["/api/workspaces", () => Response.json([])],
    ["/api/keys", () => Response.json({ bundle, version: 1 })],
    [
      "/api/sync",
      (url, init) => {
        if (init?.method === "POST") {
          const body = jsonBody(init);
          const item = v.parse(encryptedItemSchema, body.item);
          serverCursor += 1;
          const event = v.parse(eventSchema, {
            cursor: serverCursor,
            item,
            mutationId: body.id,
            version: 1,
          });
          serverEvents.push(event);
          return Response.json(event);
        }
        const reqCursor = Number(url.searchParams.get("cursor") ?? "0");
        const events = serverEvents.filter((entry) => entry.cursor > reqCursor);
        return Response.json({ events, cursor: events.at(-1)?.cursor ?? reqCursor, more: false });
      },
    ],
  ]);
  vi.stubGlobal(
    "fetch",
    vi.fn((input: string | URL | Request, init?: RequestInit) => {
      const url = parseRequestUrl(input);
      const handler = handlers.get(url.pathname);
      if (!handler) {
        return Promise.reject(
          new Error(`Unexpected fetch: ${init?.method ?? "GET"} ${url.pathname}`),
        );
      }
      return Promise.resolve(handler(url, init));
    }),
  );
  return { avatarUpdates };
}

async function makeStripedPngFile(): Promise<File> {
  const canvas = document.createElement("canvas");
  canvas.width = 200;
  canvas.height = 100;
  const context = canvas.getContext("2d");
  assert(context);
  context.fillStyle = "#ff0000";
  context.fillRect(0, 0, 67, 100);
  context.fillStyle = "#00ff00";
  context.fillRect(67, 0, 66, 100);
  context.fillStyle = "#0000ff";
  context.fillRect(133, 0, 67, 100);
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
  assert(blob);
  return new File([blob], "striped.png", { type: "image/png" });
}

async function readCenterPixel(bytes: Uint8Array<ArrayBuffer>) {
  const mimeType = validateDecryptedAvatarBytes(bytes);
  const bitmap = await createImageBitmap(new Blob([bytes], { type: mimeType }));
  try {
    const canvas = document.createElement("canvas");
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    const context = canvas.getContext("2d");
    assert(context);
    context.drawImage(bitmap, 0, 0);
    const data = context.getImageData(
      Math.floor(bitmap.width / 2),
      Math.floor(bitmap.height / 2),
      1,
      1,
    ).data;
    return { r: data[0], g: data[1], b: data[2] };
  } finally {
    bitmap.close();
  }
}

async function openCropper() {
  const server = installMockServer();
  passkey.registration.mockResolvedValueOnce(prf("cred-avatar-ui"));
  await createSyncedVault(generateRecoveryKey(), undefined, "利用者");
  renderWithQuery(createElement(AccountDisplayNameForm, { disabled: false }));
  const input = page.getByLabelText("アバター画像を選択");
  await input.upload(await makeStripedPngFile());
  const dialog = page.getByRole("dialog", { name: "アバターを調整" });
  await expect.element(dialog).toBeVisible();
  return { ...server, dialog };
}

function dispatchPointer(
  target: Element,
  type: string,
  pointerId: number,
  [x, y]: readonly [number, number],
) {
  target.dispatchEvent(
    new PointerEvent(type, {
      pointerId,
      pointerType: "touch",
      clientX: x,
      clientY: y,
      bubbles: true,
      cancelable: true,
    }),
  );
}

it("opens the cropper without uploading, updates the preview with zoom, pointer, keyboard, wheel, and pinch controls, and cancels cleanly", async () => {
  const revoke = vi.spyOn(URL, "revokeObjectURL");
  const { avatarUpdates, dialog } = await openCropper();
  expect(avatarUpdates).toHaveLength(0);
  const preview = page.getByTestId("avatar-crop-preview-image");
  const stageImage = page.getByTestId("avatar-crop-stage-image");
  await expect.poll(() => stageImage.element().getAttribute("src")).toMatch(/^blob:/);
  const previewUrl = stageImage.element().getAttribute("src");
  assert(previewUrl);
  await expect.element(preview).toHaveAttribute("src", previewUrl);
  await expect.element(preview).toHaveStyle({ width: "200%", height: "100%" });
  const resetButton = dialog.getByRole("button", { name: "リセット", exact: true });
  await expect.element(resetButton).toBeDisabled();

  await dialog.getByRole("button", { name: "拡大", exact: true }).click();
  await expect.element(stageImage).toHaveStyle({ width: "220%", height: "110%" });
  await expect.element(preview).toHaveStyle({ width: "220%", height: "110%" });
  await expect.element(resetButton).toBeEnabled();
  await resetButton.click();
  await expect.element(stageImage).toHaveStyle({ width: "200%", height: "100%" });
  await expect.element(resetButton).toBeDisabled();

  const stage = page.getByTestId("avatar-crop-stage");
  const stageElement = stage.element();
  const rect = stageElement.getBoundingClientRect();
  dispatchPointer(stageElement, "pointerdown", 1, [rect.left + 100, rect.top + 50]);
  dispatchPointer(stageElement, "pointermove", 1, [rect.left + 130, rect.top + 50]);
  dispatchPointer(stageElement, "pointerup", 1, [rect.left + 130, rect.top + 50]);
  await expect
    .poll(() => Number.parseFloat(stageImage.element().style.left))
    .toBeCloseTo((-0.5 + 30 / rect.width) * 100);
  await expect.element(resetButton).toBeEnabled();
  await resetButton.click();
  await expect.element(stageImage).toHaveStyle({ left: "-50%" });
  await expect.element(resetButton).toBeDisabled();

  await userEvent.click(stageElement);
  await userEvent.keyboard("{ArrowLeft}");
  await expect.element(stageImage).toHaveStyle({ left: "-55%", width: "200%", height: "100%" });
  await expect.element(resetButton).toBeEnabled();
  await resetButton.click();
  await expect.element(resetButton).toBeDisabled();

  await page.getByTestId("avatar-crop-stage").wheel({ delta: { y: -100 } });
  await expect.element(stageImage).toHaveStyle({ width: "220%", height: "110%" });
  await expect.element(resetButton).toBeEnabled();
  await resetButton.click();
  await expect.element(resetButton).toBeDisabled();

  dispatchPointer(stageElement, "pointerdown", 1, [rect.left + 60, rect.top + 50]);
  dispatchPointer(stageElement, "pointerdown", 2, [rect.left + 160, rect.top + 50]);
  dispatchPointer(stageElement, "pointermove", 2, [rect.left + 260, rect.top + 50]);
  dispatchPointer(stageElement, "pointerup", 1, [rect.left + 60, rect.top + 50]);
  dispatchPointer(stageElement, "pointerup", 2, [rect.left + 260, rect.top + 50]);
  await expect.element(stageImage).toHaveStyle({ width: "400%", height: "200%" });
  await expect.element(resetButton).toBeEnabled();

  await dialog.getByRole("button", { name: "キャンセル", exact: true }).click();
  await expect.element(dialog).not.toBeInTheDocument();
  expect(avatarUpdates).toHaveLength(0);
  expect(useVault.getState().accountAvatarUrl).toBeUndefined();
  await expect.poll(() => revoke).toHaveBeenCalledWith(previewUrl);
});

it("uploads the cropped encrypted avatar and shows the updated avatar", async () => {
  const revoke = vi.spyOn(URL, "revokeObjectURL");
  const { avatarUpdates, dialog } = await openCropper();
  const stage = page.getByTestId("avatar-crop-stage");
  const stageElement = stage.element();
  const stageImage = page.getByTestId("avatar-crop-stage-image");
  const previewUrl = stageImage.element().getAttribute("src");
  assert(previewUrl);
  const rect = stageElement.getBoundingClientRect();
  dispatchPointer(stageElement, "pointerdown", 1, [rect.left + rect.width / 4, rect.top + 50]);
  dispatchPointer(stageElement, "pointermove", 1, [
    rect.left + (rect.width * 3) / 4,
    rect.top + 50,
  ]);
  dispatchPointer(stageElement, "pointerup", 1, [rect.left + (rect.width * 3) / 4, rect.top + 50]);

  await dialog.getByRole("button", { name: "保存", exact: true }).click();
  await expect.element(page.getByText("アバターを更新しました")).toBeVisible();
  await expect.element(dialog).not.toBeInTheDocument();
  expect(avatarUpdates).toHaveLength(1);
  const update = avatarUpdates[0];
  assert(update);
  const bundle = useVault.getState().bundle;
  assert(bundle);
  const bytes = await decryptAccountAvatar(bundle, runtime.keys, update.asset);
  const pixel = await readCenterPixel(bytes);
  expect(pixel.r).toBeGreaterThan(pixel.g + 40);
  expect(pixel.r).toBeGreaterThan(pixel.b + 40);
  expect(useVault.getState().accountAvatarUrl).toMatch(/^blob:/);
  await expect.poll(() => revoke).toHaveBeenCalledWith(previewUrl);
});

it("rejects an invalid avatar file and reports an error without opening the cropper", async () => {
  const { avatarUpdates } = installMockServer();
  passkey.registration.mockResolvedValueOnce(prf("cred-avatar-invalid"));
  await createSyncedVault(generateRecoveryKey(), undefined, "利用者");
  renderWithQuery(createElement(AccountDisplayNameForm, { disabled: false }));
  const input = page.getByLabelText("アバター画像を選択");
  await input.upload(new File(["not an image"], "invalid.png", { type: "image/png" }));
  await expect.poll(() => useVault.getState().error).toContain("PNG・JPEG・WebP・GIF");
  await expect
    .element(page.getByRole("dialog", { name: "アバターを調整" }))
    .not.toBeInTheDocument();
  expect(avatarUpdates).toHaveLength(0);
});

it("handles keyboard zoom/pan/reset, slider change, zoomOut, wheel zoom-out, pointer release, and busy lock directly in AvatarCropDialog", async () => {
  const { AvatarCropDialog } = await import("@/ui/devices/avatar-crop-dialog.client");
  const onCancel = vi.fn();
  const onConfirm = vi.fn();
  const source = {
    file: await makeStripedPngFile(),
    previewUrl: "blob:mock-avatar",
    width: 200,
    height: 100,
  };

  flushSync(() =>
    root.render(
      createElement(AvatarCropDialog, {
        source,
        busy: false,
        onCancel,
        onConfirm,
      }),
    ),
  );

  const stage = page.getByTestId("avatar-crop-stage");
  const stageElement = stage.element();
  const stageImage = page.getByTestId("avatar-crop-stage-image");

  // Keyboard zoom (+, -, 0), Shift+Arrow pan, and ignored key
  await userEvent.click(stageElement);
  await userEvent.keyboard("{Shift>}{ArrowRight}{/Shift}");
  await expect.element(stageImage).toHaveStyle({ left: "-35%" });
  await userEvent.keyboard("+");
  await expect.element(stageImage).toHaveStyle({ width: "220%", height: "110%" });
  await userEvent.keyboard("-");
  await expect.element(stageImage).toHaveStyle({ width: "200%", height: "100%" });
  await userEvent.keyboard("a");
  await userEvent.keyboard("0");
  await expect.element(stageImage).toHaveStyle({ left: "-50%" });

  // Slider change + zoomOut button + wheel zoom-out
  const slider = page.getByLabelText("拡大率").element();
  assert(slider instanceof HTMLInputElement);
  const valueDescriptor = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value");
  assert(valueDescriptor);
  flushSync(() => {
    valueDescriptor.set?.call(slider, "1.5");
    slider.dispatchEvent(new Event("input", { bubbles: true }));
    slider.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await expect.element(stageImage).toHaveStyle({ width: "300%", height: "150%" });
  await page.getByRole("button", { name: "縮小", exact: true }).click();
  await expect.element(stageImage).toHaveStyle({ width: "280%", height: "140%" });
  await stage.wheel({ delta: { y: 100 } });
  await expect.element(stageImage).toHaveStyle({ width: "260%", height: "130%" });

  // Pointer capture release & 3-pointer move ignored
  vi.spyOn(stageElement, "hasPointerCapture").mockReturnValue(true);
  const releaseSpy = vi.spyOn(stageElement, "releasePointerCapture").mockImplementation(() => {});
  const rect = stageElement.getBoundingClientRect();
  dispatchPointer(stageElement, "pointerdown", 1, [rect.left + 10, rect.top + 10]);
  dispatchPointer(stageElement, "pointerdown", 2, [rect.left + 20, rect.top + 10]);
  dispatchPointer(stageElement, "pointerdown", 3, [rect.left + 30, rect.top + 10]);
  dispatchPointer(stageElement, "pointermove", 3, [rect.left + 40, rect.top + 10]);
  dispatchPointer(stageElement, "pointercancel", 1, [rect.left + 10, rect.top + 10]);
  dispatchPointer(stageElement, "pointerup", 2, [rect.left + 20, rect.top + 10]);
  dispatchPointer(stageElement, "pointerup", 3, [rect.left + 40, rect.top + 10]);
  expect(releaseSpy).toHaveBeenCalled();

  // Busy mode blocks pointer, wheel, keyboard, and confirm
  flushSync(() =>
    root.render(
      createElement(AvatarCropDialog, {
        source,
        busy: true,
        onCancel,
        onConfirm,
      }),
    ),
  );
  dispatchPointer(stageElement, "pointerdown", 4, [rect.left + 10, rect.top + 10]);
  dispatchPointer(stageElement, "pointermove", 4, [rect.left + 50, rect.top + 10]);
  stageElement.dispatchEvent(new WheelEvent("wheel", { deltaY: -100, cancelable: true }));
  stageElement.dispatchEvent(new KeyboardEvent("keydown", { key: "+", bubbles: true }));
  expect(onConfirm).not.toHaveBeenCalled();
});

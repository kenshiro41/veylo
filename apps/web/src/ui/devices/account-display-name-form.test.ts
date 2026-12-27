import { QueryClientProvider, type QueryClient } from "@tanstack/react-query";
import { createElement, type ReactElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { assert, afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
vi.mock("@simplewebauthn/browser", async () => {
  const { passkey } = await import("@/application/account/passkey-mock");
  return { startRegistration: passkey.registration, startAuthentication: passkey.authentication };
});
import * as v from "valibot";
import { passkey } from "@/application/account/passkey-mock";
import {
  closeAccountStore,
  createSyncedVault,
  lockVault,
  openAccountStore,
  useVault,
} from "@/application/vault.client";
import Gate from "@/ui/account/gate.client";
import TurnstileChallenge from "@/ui/account/turnstile.client";
import { AccountDisplayNameForm } from "@/ui/devices/account-display-name-form.client";
import { createQueryClient } from "@/ui/query-client";
import { encode, generateRecoveryKey } from "@veylo/crypto";
import {
  accountDisplayNameEnvelopeSchema,
  type KeyBundle,
  type Session,
  keyBundleSchema,
} from "@veylo/shared";
import { deleteAllAccountStores } from "@veylo/storage";
import { jsonBody } from "../../../../../tests/fixtures/http";
import { testSession } from "../../../../../tests/fixtures/session";

const originalSignal = Object.getOwnPropertyDescriptor(
  globalThis.PublicKeyCredential,
  "signalCurrentUserDetails",
);

let root: Root;
let container: HTMLDivElement;
let queryClient: QueryClient;

beforeEach(async () => {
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
  await lockVault();
  closeAccountStore();
  useVault.reset();
  await deleteAllAccountStores();
  if (originalSignal) {
    Object.defineProperty(
      globalThis.PublicKeyCredential,
      "signalCurrentUserDetails",
      originalSignal,
    );
  } else {
    Reflect.deleteProperty(globalThis.PublicKeyCredential, "signalCurrentUserDetails");
  }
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

function requestPath(input: string | URL | Request) {
  const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  return new URL(raw, "http://localhost").pathname;
}

function installMockServer() {
  let state: Session = { ...testSession(true), rpId: "veylo.example", encryptedDisplayName: null };
  let bundle: KeyBundle | undefined;
  const registerVerifyBodies: Record<string, unknown>[] = [];
  const handlers = new Map<string, (init?: RequestInit) => Response>([
    ["/api/turnstile/status", () => Response.json({ ok: true })],
    [
      "/api/auth/register/options",
      (init) => {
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
      (init) => {
        const body = jsonBody(init);
        registerVerifyBodies.push(body);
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
    ["/api/account/display-name", () => Response.json({ ok: true })],
    ["/api/me", () => Response.json(state)],
    ["/api/workspaces", () => Response.json([])],
    ["/api/keys", () => Response.json({ bundle, version: 1 })],
    ["/api/sync", () => Response.json({ events: [], cursor: 0, more: false })],
  ]);
  vi.stubGlobal(
    "fetch",
    vi.fn((input: string | URL | Request, init?: RequestInit) => {
      const handler = handlers.get(requestPath(input));
      return Promise.resolve(handler ? handler(init) : Response.json({ ok: true }));
    }),
  );
  return { registerVerifyBodies };
}

it("preserves status notifications when Signal API settles after a delay (success and failure)", async () => {
  installMockServer();
  passkey.registration.mockResolvedValueOnce(prf("cred-ui"));
  const firstSignal = Promise.withResolvers<void>();
  const secondSignal = Promise.withResolvers<void>();
  const signalMock = vi
    .fn()
    .mockReturnValueOnce(firstSignal.promise)
    .mockReturnValueOnce(secondSignal.promise);
  Object.defineProperty(globalThis.PublicKeyCredential, "signalCurrentUserDetails", {
    value: signalMock,
    configurable: true,
    writable: true,
  });

  await createSyncedVault(generateRecoveryKey(), undefined, "初期名");
  renderWithQuery(createElement(AccountDisplayNameForm, { disabled: false }));

  // Case 1: Delayed Signal API resolves -> success notice is shown even though accountDisplayName updated earlier.
  const input = page.getByLabelText("アカウント表示名");
  const submitButton = page.getByRole("button", { name: "表示名を保存" });
  await input.fill("遅延成功名");
  await submitButton.click();
  await expect.poll(() => useVault.getState().accountDisplayName).toBe("遅延成功名");
  await expect.element(submitButton).toBeDisabled();
  firstSignal.resolve();
  await expect.element(page.getByText("アカウント表示名を更新しました")).toBeVisible();

  // Case 2: Delayed Signal API rejects -> failure notice is shown.
  await input.fill("遅延失敗名");
  await submitButton.click();
  await expect.poll(() => useVault.getState().accountDisplayName).toBe("遅延失敗名");
  secondSignal.reject(new Error("signal failed"));
  await expect
    .element(
      page.getByText("アカウント表示名を保存しました（既存パスキーへの自動反映に失敗しました）"),
    )
    .toBeVisible();
});

it("does not store synced account display name in plaintext in D1 passkeys.name or IndexedDB meta via GateSetupDialog", async () => {
  const { registerVerifyBodies } = installMockServer();
  passkey.registration.mockResolvedValueOnce(prf("cred-gate-ui"));
  renderWithQuery(createElement(TurnstileChallenge, null, createElement(Gate)));

  await page.getByRole("button", { name: "新しく始める", exact: true }).click();
  await page.getByRole("button", { name: "複数の端末で使う", exact: true }).click();
  const secretName = "秘密の同期アカウント名";
  await page.getByLabelText("アカウント表示名（任意）").fill(secretName);
  await page.getByRole("button", { name: "保管したのでパスキーを設定" }).click();
  await expect.poll(() => useVault.getState().phase).toBe("open");

  // Verify API payload has encryptedDisplayName and NO plaintext display name (including passkeyName).
  expect(registerVerifyBodies).toHaveLength(1);
  expect(registerVerifyBodies[0]).toHaveProperty("encryptedDisplayName");
  expect(registerVerifyBodies[0]).not.toHaveProperty("passkeyName");
  expect(JSON.stringify(registerVerifyBodies[0])).not.toContain(secretName);

  // Verify IndexedDB meta stores encryptedDisplayName and NO plaintext accountLabel or plaintext copy.
  const accountId = useVault.getState().accountId;
  assert(accountId);
  const store = await openAccountStore(accountId);
  const allMeta = await store.meta.toArray();
  expect(allMeta.some((entry) => entry.key === "encryptedDisplayName")).toBe(true);
  expect(allMeta.some((entry) => entry.key === "accountLabel")).toBe(false);
  expect(JSON.stringify(allMeta)).not.toContain(secretName);
});

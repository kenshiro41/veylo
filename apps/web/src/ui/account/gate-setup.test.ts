import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { passkey } from "@/application/account/passkey-mock";
import { routeFetch } from "../../../../../tests/fixtures/http";
vi.mock("@simplewebauthn/browser", async () => {
  const mock = await import("@/application/account/passkey-mock");
  return {
    startRegistration: mock.passkey.registration,
    startAuthentication: mock.passkey.authentication,
  };
});
import { mount, registerFixtureHooks } from "@/ui/ui.fixture";
import { api } from "@veylo/api-client";

registerFixtureHooks({ seedVault: false });

type WidgetOptions = Parameters<NonNullable<Window["turnstile"]>["render"]>[1];

function installWidget() {
  const instances: WidgetOptions[] = [];
  const render = (container: HTMLElement, options: WidgetOptions) => {
    instances.push(options);
    for (const [label, callback] of [
      ["確認を完了", () => options.callback("test-token")],
      ["確認に失敗", options["error-callback"]],
      ["確認が期限切れ", options["expired-callback"]],
      ["確認がタイムアウト", options["timeout-callback"]],
    ] as const) {
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = label;
      button.addEventListener("click", callback);
      container.appendChild(button);
    }
    return String(instances.length);
  };
  vi.stubGlobal("turnstile", { render, remove: vi.fn() });
  return instances;
}

function challengeResponse() {
  return Response.json({ error: "TURNSTILE_REQUIRED", sitekey: "test" }, { status: 403 });
}

function installServer(initialClearance = false, verification?: Promise<void>) {
  let cleared = initialClearance;
  const fetch = vi.fn(async (path: string, init?: RequestInit) => {
    if (path === "/api/turnstile/verify") {
      if (verification) await verification;
      init?.signal?.throwIfAborted();
      cleared = true;
      return Response.json({ ok: true });
    }
    if (path === "/api/turnstile/status") {
      return cleared ? Response.json({ ok: true }) : challengeResponse();
    }
    return Response.json({ error: "AUTH_REQUIRED" }, { status: 401 });
  });
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

const setupButton = () => page.getByRole("button", { name: "保管したのでパスキーを設定" });
const setupDialog = () => page.getByRole("dialog", { name: "復旧キーを保管してください" });
const labelField = () => page.getByLabelText("アカウント表示名（任意）");

async function chooseSync() {
  mount();
  await page.getByRole("button", { name: "新しく始める", exact: true }).click();
  await page.getByRole("button", { name: "複数の端末で使う", exact: true }).click();
}

it("requires server clearance in the recovery dialog and keeps the setup input during retries", async () => {
  installWidget();
  installServer();
  await chooseSync();
  const dialog = setupDialog();
  await labelField().fill("テストPC");
  const key = document.querySelector('[data-testid="recovery-key"]')?.textContent;
  await expect.element(dialog.getByRole("button", { name: "確認を完了" })).toBeVisible();
  await expect.element(setupButton()).toBeDisabled();
  await expect
    .element(page.getByRole("dialog", { name: "安全確認", exact: true }))
    .not.toBeInTheDocument();

  for (const failure of ["確認に失敗", "確認が期限切れ", "確認がタイムアウト", "安全確認を中止"]) {
    await dialog.getByRole("button", { name: failure, exact: true }).click();
    await expect.element(setupButton()).toBeDisabled();
    await expect.element(labelField()).toHaveValue("テストPC");
    expect(document.querySelector('[data-testid="recovery-key"]')?.textContent).toBe(key);
    await dialog.getByRole("button", { name: "安全確認を再試行" }).click();
  }
  await dialog.getByRole("button", { name: "確認を完了" }).click();
  await expect.element(setupButton()).toBeEnabled();
  await expect.element(dialog.getByRole("button", { name: "確認を完了" })).not.toBeInTheDocument();
});

it("does not show a widget when the server already recognizes clearance", async () => {
  installWidget();
  installServer(true);
  await chooseSync();
  await expect.element(setupButton()).toBeEnabled();
  await expect
    .element(setupDialog().getByRole("button", { name: "確認を完了" }))
    .not.toBeInTheDocument();
});

it("discards a closed setup and ignores callbacks from its obsolete widget", async () => {
  const instances = installWidget();
  const fetch = installServer();
  await chooseSync();
  await labelField().fill("旧端末");
  await expect.element(setupDialog().getByRole("button", { name: "確認を完了" })).toBeVisible();
  const oldKey = document.querySelector('[data-testid="recovery-key"]')?.textContent;
  await setupDialog().getByRole("button", { name: "閉じる", exact: true }).click();
  await expect.element(setupDialog()).not.toBeInTheDocument();
  await page.getByRole("button", { name: "複数の端末で使う", exact: true }).click();
  await expect.element(setupDialog().getByRole("button", { name: "確認を完了" })).toBeVisible();
  instances[0].callback("obsolete-token");
  await expect.element(setupButton()).toBeDisabled();
  await expect.element(labelField()).toHaveValue("");
  expect(document.querySelector('[data-testid="recovery-key"]')?.textContent).not.toBe(oldKey);
  expect(fetch.mock.calls.filter(([path]) => path === "/api/turnstile/verify")).toHaveLength(0);
  await setupDialog().getByRole("button", { name: "確認を完了" }).click();
  await expect.element(setupButton()).toBeEnabled();
});

it("keeps registration disabled until server verification completes", async () => {
  installWidget();
  const verification = Promise.withResolvers<void>();
  const fetch = installServer(false, verification.promise);
  await chooseSync();
  await setupDialog().getByRole("button", { name: "確認を完了" }).click();
  await expect
    .poll(() => fetch.mock.calls.some(([path]) => path === "/api/turnstile/verify"))
    .toBe(true);
  await expect.element(setupButton()).toBeDisabled();
  verification.resolve();
  await expect.element(setupButton()).toBeEnabled();
});

it("does not require clearance to prepare a local vault", async () => {
  const fetch = installServer();
  mount();
  await page.getByRole("button", { name: "新しく始める", exact: true }).click();
  await page.getByRole("button", { name: "この端末だけで使う", exact: true }).click();
  await expect.element(setupButton()).toBeEnabled();
  expect(fetch.mock.calls.filter(([path]) => path.startsWith("/api/turnstile/"))).toHaveLength(0);
});

it("closing setup preserves verification already in flight for another status caller", async () => {
  const instances = installWidget();
  const verification = Promise.withResolvers<void>();
  const fetch = installServer(false, verification.promise);
  await chooseSync();
  const dialog = setupDialog();
  await expect.element(dialog.getByRole("button", { name: "確認を完了" })).toBeVisible();
  const other = api.v1.turnstile.status();
  await expect
    .poll(() => fetch.mock.calls.filter(([path]) => path === "/api/turnstile/status").length)
    .toBe(2);
  await dialog.getByRole("button", { name: "確認を完了" }).click();
  await expect.element(dialog.getByText("安全確認を検証中…")).toBeVisible();
  await dialog.getByRole("button", { name: "閉じる", exact: true }).click();
  const modal = page.getByRole("dialog", { name: "安全確認", exact: true });
  await expect.element(modal.getByText("安全確認を検証中…")).toBeVisible();
  expect(instances).toHaveLength(1);
  verification.resolve();
  await expect(other).resolves.toBeUndefined();
  await expect.element(modal).not.toBeInTheDocument();
  expect(fetch.mock.calls.filter(([path]) => path === "/api/turnstile/verify")).toHaveLength(1);
});

it("does not reopen a challenge for a status response received after closing setup", async () => {
  installWidget();
  const response = Promise.withResolvers<Response>();
  const fetch = createPendingTurnstileStatusFetch(response.promise);
  vi.stubGlobal("fetch", fetch);
  await chooseSync();
  await expect
    .poll(() => fetch.mock.calls.some(([path]) => path === "/api/turnstile/status"))
    .toBe(true);
  await setupDialog().getByRole("button", { name: "閉じる", exact: true }).click();
  response.resolve(challengeResponse());
  await expect.element(setupDialog()).not.toBeInTheDocument();
  await page.getByRole("button", { name: "この端末だけで使う", exact: true }).click();
  await expect.element(setupButton()).toBeEnabled();
  await expect
    .element(page.getByRole("dialog", { name: "安全確認", exact: true }))
    .not.toBeInTheDocument();
});

it("cancels an in-flight widget verification when the last setup waiter closes", async () => {
  installWidget();
  const verification = Promise.withResolvers<void>();
  const fetch = installServer(false, verification.promise);
  await chooseSync();
  await setupDialog().getByRole("button", { name: "確認を完了" }).click();
  await expect
    .poll(() => fetch.mock.calls.some(([path]) => path === "/api/turnstile/verify"))
    .toBe(true);
  const request = fetch.mock.calls.find(([path]) => path === "/api/turnstile/verify");
  await setupDialog().getByRole("button", { name: "閉じる", exact: true }).click();
  await expect.poll(() => request?.[1]?.signal?.aborted).toBe(true);
  verification.resolve();
  await page.getByRole("button", { name: "複数の端末で使う", exact: true }).click();
  await expect.element(setupDialog().getByRole("button", { name: "確認を完了" })).toBeVisible();
  await expect.element(setupButton()).toBeDisabled();
  await setupDialog().getByRole("button", { name: "確認を完了" }).click();
  await expect.element(setupButton()).toBeEnabled();
});

it("cancels a queued session lock before any registration options are requested", async () => {
  const fetch = installServer(true);
  await chooseSync();
  await expect.element(setupButton()).toBeEnabled();
  const held = Promise.withResolvers<void>();
  const acquired = Promise.withResolvers<void>();
  const lock = navigator.locks.request("veylo-session", async () => {
    acquired.resolve();
    await held.promise;
  });
  await acquired.promise;
  try {
    await setupButton().click();
    await expect
      .poll(async () => {
        const { pending } = await navigator.locks.query();
        return pending?.some((entry) => entry.name === "veylo-session");
      })
      .toBe(true);
    await setupDialog().getByRole("button", { name: "登録準備を中止" }).click();
    await expect.element(setupButton()).toBeEnabled();
    await expect.element(setupDialog().getByText("登録の準備を中止しました")).toBeVisible();
    await expect.element(page.getByRole("alert")).not.toBeInTheDocument();
    await expect
      .poll(async () => {
        const { pending } = await navigator.locks.query();
        return pending?.filter((entry) => entry.name === "veylo-session").length;
      })
      .toBe(0);
  } finally {
    held.resolve();
    await lock;
  }
  await navigator.locks.request("veylo-session", () => {});
  expect(fetch.mock.calls.map(([path]) => path)).not.toContain("/api/auth/register/options");
  expect(fetch.mock.calls.filter(([path]) => path === "/api/turnstile/status")).toHaveLength(1);
  await expect.element(setupButton()).toBeEnabled();
});

it("returns to clearance verification when the register options widget fails", async () => {
  installWidget();
  const fetch = installServer(true);
  const normal = fetch.getMockImplementation();
  fetch.mockImplementation(createExpiredClearanceFetch(normal));
  await chooseSync();
  await expect.element(setupButton()).toBeEnabled();
  await setupButton().click();
  await setupDialog().getByRole("button", { name: "確認に失敗", exact: true }).click();
  await expect.element(setupButton()).toBeDisabled();
  await setupDialog().getByRole("button", { name: "安全確認を再試行" }).click();
  await expect.element(setupButton()).toBeDisabled();
  await setupDialog().getByRole("button", { name: "確認を完了" }).click();
  await expect.element(setupButton()).toBeEnabled();
  expect(fetch.mock.calls.filter(([path]) => path === "/api/auth/register/options")).toHaveLength(
    1,
  );
});

it("retries a cancelled WebAuthn ceremony using the existing clearance", async () => {
  const fetch = installServer(true);
  const normal = fetch.getMockImplementation();
  const options = {
    challenge: "challenge",
    rp: { name: "Veylo" },
    user: { id: "u", name: "u", displayName: "u" },
    pubKeyCredParams: [{ type: "public-key", alg: -7 }],
    deviceId: crypto.randomUUID(),
    expiresInMs: 300000,
  };
  fetch.mockImplementation(createRegisterOptionsFallbackFetch(options, normal));
  const cancelled = new DOMException("User cancelled", "NotAllowedError");
  const pendingRetry = Promise.withResolvers<never>();
  passkey.registration
    .mockReset()
    .mockRejectedValueOnce(cancelled)
    .mockImplementationOnce(() => pendingRetry.promise);
  await chooseSync();
  await labelField().fill("テストPC");
  await setupButton().click();
  await expect
    .element(setupDialog().getByText("パスキーを選び直して再試行してください", { exact: false }))
    .toBeVisible();
  await expect.element(page.getByRole("alert")).not.toBeInTheDocument();
  await expect.element(setupButton()).toBeEnabled();
  await setupButton().click();
  await expect.poll(() => passkey.registration.mock.calls.length).toBe(2);
  await expect
    .element(setupDialog().getByText("パスキーを選び直して再試行してください", { exact: false }))
    .not.toBeInTheDocument();
  await expect.element(page.getByRole("alert")).not.toBeInTheDocument();
  pendingRetry.reject(cancelled);
  await expect
    .element(setupDialog().getByText("パスキーを選び直して再試行してください", { exact: false }))
    .toBeVisible();
  await expect.element(setupButton()).toBeEnabled();
  await expect.element(labelField()).toHaveValue("テストPC");
  expect(fetch.mock.calls.filter(([path]) => path === "/api/turnstile/status")).toHaveLength(1);
  expect(fetch.mock.calls.filter(([path]) => path === "/api/auth/register/options")).toHaveLength(
    2,
  );
});

function createPendingTurnstileStatusFetch(pending: Promise<Response>) {
  return vi.fn(async (path: string) =>
    path === "/api/turnstile/status"
      ? pending
      : Response.json({ error: "AUTH_REQUIRED" }, { status: 401 }),
  );
}

function createExpiredClearanceFetch(
  normal: ((path: string, init?: RequestInit) => Promise<Response>) | undefined,
) {
  const forward = (path: string, init?: RequestInit) =>
    normal?.(path, init) ?? Promise.reject(new Error("unexpected request"));
  let statusHandler = forward;
  return routeFetch(
    {
      "/api/auth/register/options": () => {
        statusHandler = () => Promise.resolve(challengeResponse());
        return challengeResponse();
      },
      "/api/turnstile/status": (path, init) => statusHandler(path, init),
      "/api/turnstile/verify": (path, init) => {
        statusHandler = forward;
        return forward(path, init);
      },
    },
    forward,
  );
}

function createRegisterOptionsFallbackFetch(
  options: unknown,
  normal: ((path: string, init?: RequestInit) => Promise<Response>) | undefined,
) {
  return routeFetch(
    {
      "/api/auth/register/options": () => Response.json(options),
    },
    (path, init) => normal?.(path, init) ?? Promise.reject(new Error("unexpected request")),
  );
}

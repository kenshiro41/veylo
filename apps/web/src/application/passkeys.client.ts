import {
  type KeyBundle,
  authenticationOptionsSchema,
  registrationOptionsSchema,
  sessionSchema,
} from "@veylo/shared";
import { startRegistration, startAuthentication } from "@simplewebauthn/browser";
import { request } from "@veylo/api-client";
export async function authenticate(mode: "register" | "login", bundle?: KeyBundle) {
  if (mode === "register") {
    if (!bundle) throw new Error("先にこの端末で保管庫を作成してください");
    const options = registrationOptionsSchema.parse(
      await request("/auth/register/options", { bundleId: bundle.id }),
    );
    const response = await startRegistration({ optionsJSON: options });
    return sessionSchema.parse(await request("/auth/register/verify", { response, bundle }));
  }
  const options = authenticationOptionsSchema.parse(await request("/auth/login/options", {}));
  return sessionSchema.parse(
    await request("/auth/login/verify", await startAuthentication({ optionsJSON: options })),
  );
}
export function withSessionChange<T>(action: () => Promise<T>) {
  const browser: Partial<Pick<Navigator, "locks">> = navigator;
  return browser.locks ? browser.locks.request("veylo-session", action) : action();
}
export function reauthenticate() {
  return withSessionChange(assertPasskey);
}
async function assertPasskey() {
  const options = authenticationOptionsSchema.parse(await request("/auth/reauth/options", {}));
  await request("/auth/reauth/verify", await startAuthentication({ optionsJSON: options }));
}
export function addPasskey() {
  return withSessionChange(async () => {
    await assertPasskey();
    const options = registrationOptionsSchema.parse(await request("/auth/passkeys/options", {}));
    await request("/auth/passkeys/verify", await startRegistration({ optionsJSON: options }));
  });
}

import {
  type KeyBundle,
  authenticationOptionsSchema,
  registrationOptionsSchema,
  sessionSchema,
} from "@veylo/shared";
import { startRegistration, startAuthentication } from "@simplewebauthn/browser";
import { request } from "@veylo/api-client";
export async function authenticate(mode: "register" | "login", bundle?: KeyBundle) {
  let session: { approved: boolean; userId: string; deviceId: string };
  if (mode === "register") {
    if (!bundle) throw new Error("先にこの端末で保管庫を作成してください");
    const options = registrationOptionsSchema.parse(
      await request("/auth/register/options", { bundleId: bundle.id }),
    );
    const response = await startRegistration({ optionsJSON: options });
    session = sessionSchema.parse(await request("/auth/register/verify", { response, bundle }));
  } else {
    const options = authenticationOptionsSchema.parse(await request("/auth/login/options", {}));
    session = sessionSchema.parse(
      await request("/auth/login/verify", await startAuthentication({ optionsJSON: options })),
    );
  }
  return session;
}
export async function reauthenticate() {
  const options = authenticationOptionsSchema.parse(await request("/auth/reauth/options", {}));
  await request("/auth/reauth/verify", await startAuthentication({ optionsJSON: options }));
}

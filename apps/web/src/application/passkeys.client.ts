import { startRegistration, startAuthentication } from "@simplewebauthn/browser";
import { request } from "@veylo/api-client";
import type { KeyBundle } from "@veylo/shared";

export async function authenticate(mode: "register" | "login", bundle?: KeyBundle) {
  if (mode === "register" && !bundle) throw new Error("先にこの端末で保管庫を作成してください");
  let session: { approved: boolean; userId: string; deviceId: string };
  if (mode === "register") {
    const options = await request<Parameters<typeof startRegistration>[0]["optionsJSON"]>(
      "/auth/register/options",
      { bundleId: bundle!.id },
    );
    const response = await startRegistration({ optionsJSON: options });
    session = await request("/auth/register/verify", { response, bundle });
  } else {
    const options = await request<Parameters<typeof startAuthentication>[0]["optionsJSON"]>(
      "/auth/login/options",
      {},
    );
    session = await request(
      "/auth/login/verify",
      await startAuthentication({ optionsJSON: options }),
    );
  }
  return session;
}

export async function reauthenticate() {
  const options = await request<Parameters<typeof startAuthentication>[0]["optionsJSON"]>(
    "/auth/reauth/options",
    {},
  );
  await request("/auth/reauth/verify", await startAuthentication({ optionsJSON: options }));
}

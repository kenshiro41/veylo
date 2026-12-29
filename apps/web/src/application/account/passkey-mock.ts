import { vi } from "vite-plus/test";
export const passkey = { registration: vi.fn(), authentication: vi.fn() };
export const webauthn = {
  startRegistration: passkey.registration,
  startAuthentication: passkey.authentication,
};

import { expect, it } from "vite-plus/test";
import { deviceScopeChanged, sessionChanged } from "@/application/account/session-changes.client";
import { type Session } from "@veylo/shared";

const session: Session = { userId: "user", deviceId: "device", approved: true };

it("distinguishes a new session from a change of device scope", () => {
  expect(deviceScopeChanged(null, session)).toBe(false);
  expect(sessionChanged(null, session)).toBe(true);
  expect(deviceScopeChanged(session, { ...session })).toBe(false);
  expect(sessionChanged(session, { ...session })).toBe(false);
  expect(deviceScopeChanged(session, { ...session, userId: "other" })).toBe(true);
  expect(deviceScopeChanged(session, { ...session, deviceId: "other" })).toBe(true);
});

const changes: Partial<Session>[] = [
  { userId: "other" },
  { deviceId: "other" },
  { approved: false },
  { deviceKeyEnrolled: true },
  { hasGrant: true },
  { hasRecoveryKey: true },
  { keyFingerprint: "fingerprint" },
  { rpId: "example.com" },
];

it.each(changes)("detects changed session fields %j", (change) => {
  expect(sessionChanged(session, { ...session, ...change })).toBe(true);
});

it("compares encrypted display names by content rather than object identity", () => {
  const envelope = { v: 1 as const, iv: "A".repeat(16), data: "B".repeat(23) };
  const previous = { ...session, encryptedDisplayName: envelope };
  expect(sessionChanged(session, previous)).toBe(true);
  const unchanged = { ...previous, encryptedDisplayName: { ...envelope } };
  expect(sessionChanged(previous, unchanged)).toBe(false);
  expect(sessionChanged(previous, { ...previous, encryptedDisplayName: null })).toBe(true);
  const changed = { ...previous, encryptedDisplayName: { ...envelope, data: "C".repeat(23) } };
  expect(sessionChanged(previous, changed)).toBe(true);
  expect(deviceScopeChanged(previous, { ...previous, approved: false })).toBe(false);
});

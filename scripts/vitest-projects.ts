// Keep the environment selection independent from the opt-in lists.
export const nodeTestPatterns = [
  "apps/web/src/**/*.node.test.{ts,tsx}",
  "packages/{crypto,storage,sync}/src/**/*.node.test.ts",
  "tests/**/*.node.test.ts",
];

export const nodeIncludes = [
  "apps/api/src/**/*.test.ts",
  "apps/web/src/server.test.ts",
  ...nodeTestPatterns,
  "scripts/css-modules.test.ts",
  "scripts/css-modules-build.test.ts",
  "packages/{api-client,auth,core,db,shared}/src/**/*.test.ts",
];

export const browserIncludes = [
  "apps/web/src/{application,ui}/**/*.test.{ts,tsx}",
  "packages/{crypto,storage,sync}/src/**/*.test.ts",
  "tests/**/*.test.ts",
];

// Explicit opt-in from the previously doctor-verified suites; never use globs here.
// New tests and tests requiring shared-state cleanup beyond the verified contract stay isolated.
export const nodeNonIsolated = [
  "apps/api/src/devices/device-name.test.ts",
  "apps/api/src/observability/log-failure.test.ts",
  "apps/api/src/room-bridge.test.ts",
  "apps/web/src/application/account/local-passkeys.node.test.ts",
  "apps/web/src/application/account/session-changes.node.test.ts",
  "apps/web/src/application/managed-socket.node.test.ts",
  "apps/web/src/application/observability/error-tracking.node.test.ts",
  "apps/web/src/application/pages/page-pending-counts.node.test.ts",
  "apps/web/src/application/pages/page-search.node.test.ts",
  "apps/web/src/application/vault-state.node.test.ts",
  "apps/web/src/application/workspaces/workspace-list.node.test.ts",
  "apps/web/src/ui/account/turnstile-coordinator.node.test.ts",
  "apps/web/src/ui/editor/page-find.node.test.ts",
  "apps/web/src/ui/pages/page-tree-model.node.test.ts",
  "apps/web/src/ui/pages/quick-open-model.node.test.ts",
  "packages/api-client/src/api-v1.test.ts",
  "packages/auth/src/auth.test.ts",
  "packages/core/src/core.test.ts",
  "packages/crypto/src/base64url.node.test.ts",
  "packages/crypto/src/payload.node.test.ts",
  "packages/db/src/db-auth-rate-limits.test.ts",
  "packages/db/src/db-device-keys-approval.test.ts",
  "packages/db/src/db-device-keys-rotation.test.ts",
  "packages/db/src/db-device-keys-sessions.test.ts",
  "packages/db/src/db-devices.test.ts",
  "packages/db/src/db-history.test.ts",
  "packages/db/src/db-key-history.test.ts",
  "packages/db/src/db-oob-approval.test.ts",
  "packages/db/src/db-passkey-access.test.ts",
  "packages/db/src/db-registration-history.test.ts",
  "packages/db/src/db-registration.test.ts",
  "packages/db/src/db-schema.test.ts",
  "packages/db/src/db-workspace-key-history.test.ts",
  "packages/db/src/db.test.ts",
  "packages/shared/src/account-passkeys.test.ts",
  "packages/shared/src/requests.test.ts",
  "packages/shared/src/shared.test.ts",
  "packages/shared/src/validation.test.ts",
  "scripts/css-modules-build.test.ts",
  "scripts/css-modules.test.ts",
  "tests/fixtures/d1.node.test.ts",
];

export const browserNonIsolated = [
  "packages/crypto/src/account-profile.test.ts",
  "packages/crypto/src/crypto-authentication.test.ts",
  "packages/crypto/src/crypto-compatibility.test.ts",
  "packages/crypto/src/crypto-primitives.test.ts",
  "packages/crypto/src/crypto.test.ts",
  "packages/crypto/src/device-approval.test.ts",
  "packages/crypto/src/device-keys.test.ts",
  "packages/crypto/src/key-history.test.ts",
  "packages/crypto/src/passkey-access.test.ts",
  "packages/crypto/src/payload.test.ts",
  "packages/crypto/src/vault-history.test.ts",
  "packages/crypto/src/workspace.test.ts",
  "packages/storage/src/accounts.test.ts",
  "packages/storage/src/storage.test.ts",
  "packages/sync/src/sync-batch-recovery.test.ts",
  "packages/sync/src/sync-checkpoints.test.ts",
  "packages/sync/src/sync-outbox.test.ts",
  "packages/sync/src/sync.test.ts",
];

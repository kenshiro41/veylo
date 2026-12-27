import { sql } from "drizzle-orm";
import {
  sqliteTable,
  check,
  text,
  integer,
  index,
  primaryKey,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";
import type {
  Workspace,
  WorkspaceCheckpoint,
  WorkspaceKeyGrant,
  Envelope,
  KeyBundle,
  EncryptedItem,
  OobApprovalRequest,
  OobApprovalReceipt,
} from "@veylo/shared";
import type { KeyHistorySegment } from "@veylo/shared/key-history";

export const users = sqliteTable("users", {
  id: text().primaryKey(),
  bundle: text({ mode: "json" }).$type<KeyBundle>().notNull(),
  bundleVersion: integer().notNull().default(1),
  createdAt: integer().notNull(),
  recoveryPublicKey: text(),
  accessKeyVersion: integer().notNull().default(1),
  encryptedDisplayName: text({ mode: "json" }).$type<Envelope>(),
  minDeviceSuite: integer().notNull().default(1),
});
export const devices = sqliteTable(
  "devices",
  {
    id: text().primaryKey(),
    userId: text()
      .notNull()
      .references(() => users.id),
    tokenHash: text().notNull().unique(),
    name: text().notNull(),
    status: text({ enum: ["pending", "approved", "revoked", "rejected"] }).notNull(),
    createdAt: integer().notNull(),
    lastSeenAt: integer().notNull(),
    signPublicKey: text(),
    encryptPublicKey: text(),
    keyFingerprint: text(),
    approvedAt: integer(),
    approvedByDeviceId: text(),
  },
  (t) => [index("devices_user").on(t.userId)],
);
export const passkeys = sqliteTable("passkeys", {
  id: text().primaryKey(),
  userId: text()
    .notNull()
    .references(() => users.id),
  publicKey: text().notNull(),
  counter: integer().notNull(),
  transports: text({ mode: "json" }).$type<string[]>().notNull(),
  createdAt: integer().notNull(),
  name: text().notNull().default(""),
  deviceType: text(),
  backedUp: integer({ mode: "boolean" }).notNull().default(false),
  lastUsedAt: integer(),
});
export const sessions = sqliteTable(
  "sessions",
  {
    id: text().primaryKey(),
    userId: text()
      .notNull()
      .references(() => users.id),
    deviceId: text()
      .notNull()
      .references(() => devices.id),
    expiresAt: integer().notNull(),
    reauthAt: integer().notNull(),
    createdAt: integer().notNull(),
    credentialId: text(),
    lastActivityAt: integer(),
    familyId: text(),
    // Public, opaque identifier for session management. This is deliberately
    // separate from the hashed bearer token in `id`.
    managementId: text().notNull().default(""),
  },
  (t) => [
    index("sessions_user_expires").on(t.userId, t.expiresAt),
    uniqueIndex("sessions_management_id").on(t.managementId),
    index("sessions_family").on(t.familyId),
  ],
);
export const vaults = sqliteTable(
  "vaults",
  {
    id: text().primaryKey(),
    userId: text()
      .notNull()
      .references(() => users.id),
    kind: text().notNull(),
    cryptoVersion: integer().notNull().default(1),
    keyVersion: integer().notNull(),
    updatedAt: integer().notNull(),
    deleted: integer({ mode: "boolean" }).notNull().default(false),
  },
  (t) => [index("vaults_user_kind").on(t.userId, t.kind)],
);
export const vaultKeys = sqliteTable(
  "vault_keys",
  {
    id: text().primaryKey(),
    vaultId: text()
      .notNull()
      .references(() => vaults.id),
    keyVersion: integer().notNull(),
    master: text({ mode: "json" }).$type<Envelope>().notNull(),
    recovery: text({ mode: "json" }).$type<Envelope>().notNull(),
    cryptoVersion: integer().notNull().default(1),
    updatedAt: integer().notNull(),
  },
  (t) => [uniqueIndex("vault_keys_version").on(t.vaultId, t.keyVersion)],
);
export const keyHistorySegments = sqliteTable(
  "key_history_segments",
  {
    vaultId: text()
      .notNull()
      .references(() => vaults.id),
    keyVersion: integer().notNull(),
    segment: text({ mode: "json" }).$type<KeyHistorySegment>().notNull(),
  },
  (t) => [primaryKey({ columns: [t.vaultId, t.keyVersion] })],
);
export const syncEvents = sqliteTable(
  "sync_events",
  {
    cursor: integer().primaryKey(),
    userId: text().notNull(),
    vaultId: text()
      .notNull()
      .references(() => vaults.id),
    mutationId: text().notNull().unique(),
    itemId: text().notNull(),
    version: integer().notNull(),
    ciphertext: text({ mode: "json" }).$type<EncryptedItem>().notNull(),
    workspaceId: text(),
    navigationChanged: integer({ mode: "boolean" }).notNull().default(true),
  },
  (t) => [
    index("events_user_scope_cursor").on(t.userId, t.workspaceId, t.cursor),
    index("events_navigation_cursor")
      .on(t.userId, t.workspaceId, t.cursor)
      .where(sql`navigation_changed = 1`),
    uniqueIndex("events_item_version").on(t.itemId, t.version),
  ],
);
export const challenges = sqliteTable("auth_challenges", {
  id: text().primaryKey(),
  challenge: text().notNull(),
  purpose: text({
    enum: [
      "register",
      "login",
      "reauth",
      "add-passkey",
      "device-grant",
      "workspace-grant",
      "device-approval-request",
      "device-recover",
      "device-enroll",
      "register-recovery",
    ],
  }).notNull(),
  userId: text(),
  sessionId: text(),
  deviceId: text().notNull(),
  expiresAt: integer().notNull(),
});
export const registrationKeyHistory = sqliteTable(
  "registration_key_history",
  {
    challengeId: text().notNull(),
    vaultId: text().notNull(),
    keyVersion: integer().notNull(),
    segment: text({ mode: "json" }).$type<KeyHistorySegment>().notNull(),
    expiresAt: integer().notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.challengeId, t.vaultId, t.keyVersion] }),
    index("registration_key_history_expiry").on(t.expiresAt),
  ],
);
export const deviceKeyGrants = sqliteTable(
  "device_key_grants",
  {
    id: text().primaryKey(),
    userId: text()
      .notNull()
      .references(() => users.id),
    targetDeviceId: text()
      .notNull()
      .references(() => devices.id),
    approverDeviceId: text()
      .notNull()
      .references(() => devices.id),
    approverKind: text({ enum: ["device", "recovery"] }).notNull(),
    accessKeyVersion: integer().notNull(),
    ephemeralPublicKey: text().notNull(),
    wrappedKey: text({ mode: "json" }).$type<Envelope>().notNull(),
    signature: text().notNull(),
    createdAt: integer().notNull(),
  },
  (t) => [
    uniqueIndex("device_key_grants_target").on(t.targetDeviceId),
    index("device_key_grants_user").on(t.userId),
  ],
);
export const deviceApprovalRequests = sqliteTable(
  "device_approval_requests",
  {
    targetDeviceId: text().primaryKey(),
    userId: text().notNull(),
    sessionId: text().notNull(),
    requestId: text().notNull().unique(),
    request: text({ mode: "json" }).$type<OobApprovalRequest>().notNull(),
    requestMac: text().notNull(),
    expiresAt: integer().notNull(),
    previousGrantId: text(),
    receipt: text({ mode: "json" }).$type<OobApprovalReceipt>(),
  },
  (t) => [index("device_approval_requests_expiry").on(t.expiresAt)],
);
export const attachments = sqliteTable("attachments", {
  id: text().primaryKey(),
  userId: text().notNull(),
  vaultId: text()
    .notNull()
    .references(() => vaults.id),
  objectKey: text().notNull(),
  createdAt: integer().notNull(),
});

export const workspaces = sqliteTable("workspaces", {
  id: text()
    .primaryKey()
    .references(() => vaults.id),
  ownerId: text()
    .notNull()
    .references(() => users.id),
  metadata: text({ mode: "json" }).$type<Envelope>(),
  rotationPending: integer({ mode: "boolean" }).notNull().default(false),
  lastRotationCommit: text(),
  lastRotationDigest: text(),
  lastRotationCheckpoint: text({ mode: "json" }).$type<WorkspaceCheckpoint>(),
});
export const workspaceRotationCheckpoints = sqliteTable(
  "workspace_rotation_checkpoints",
  {
    workspaceId: text()
      .notNull()
      .references(() => workspaces.id),
    keyVersion: integer().notNull(),
    digest: text().notNull(),
    checkpoint: text({ mode: "json" }).$type<WorkspaceCheckpoint>().notNull(),
  },
  (t) => [primaryKey({ columns: [t.workspaceId, t.keyVersion] })],
);
export const workspaceKeyGrants = sqliteTable(
  "workspace_key_grants",
  {
    id: text().primaryKey(),
    workspaceId: text()
      .notNull()
      .references(() => workspaces.id),
    keyVersion: integer().notNull(),
    membershipId: text().notNull(),
    targetUserId: text()
      .notNull()
      .references(() => users.id),
    targetDeviceId: text()
      .notNull()
      .references(() => devices.id),
    targetKeyFingerprint: text().notNull(),
    approverDeviceId: text().notNull(),
    approverSignPublicKey: text().notNull(),
    approverKeyFingerprint: text().notNull(),
    suite: text().$type<WorkspaceKeyGrant["suite"]>().notNull(),
    ephemeralPublicKey: text().notNull(),
    wrappedKey: text({ mode: "json" }).$type<Envelope>().notNull(),
    signature: text().notNull(),
    createdAt: integer().notNull(),
  },
  (t) => [
    uniqueIndex("workspace_key_grants_target").on(t.workspaceId, t.targetDeviceId),
    index("workspace_key_grants_membership").on(t.workspaceId, t.membershipId),
  ],
);
export const workspaceMembers = sqliteTable(
  "workspace_members",
  {
    id: text().primaryKey(),
    workspaceId: text()
      .notNull()
      .references(() => workspaces.id),
    userId: text()
      .notNull()
      .references(() => users.id),
    access: text({ mode: "json" }).$type<Workspace["access"]>().notNull(),
    role: text({ enum: ["viewer", "editor"] })
      .notNull()
      .default("editor"),
    joinedKeyVersion: integer().notNull().default(1),
  },
  (t) => [
    uniqueIndex("workspace_members_user").on(t.workspaceId, t.userId),
    index("workspace_members_by_user").on(t.userId),
  ],
);
export const workspaceInvitations = sqliteTable("workspace_invitations", {
  id: text().primaryKey(),
  workspaceId: text()
    .notNull()
    .references(() => workspaces.id),
  tokenHash: text().notNull(),
  encryptedKey: text({ mode: "json" }).$type<Envelope>().notNull(),
  expiresAt: integer().notNull(),
  role: text({ enum: ["viewer", "editor"] })
    .notNull()
    .default("editor"),
});
export const authFailureLimits = sqliteTable(
  "auth_failure_limits",
  {
    keyHash: text().primaryKey(),
    userId: text()
      .notNull()
      .references(() => users.id),
    scope: text({
      enum: ["reauth_account", "reauth_passkey", "device_recover", "recovery_key_register"],
    }).notNull(),
    failures: integer().notNull(),
    windowEndsAt: integer().notNull(),
    blockedUntil: integer().notNull(),
  },
  (t) => [
    index("auth_failure_limits_user").on(t.userId),
    index("auth_failure_limits_expiry").on(t.windowEndsAt),
  ],
);

export const compromiseTargets = sqliteTable(
  "compromise_targets",
  {
    userId: text()
      .notNull()
      .references(() => users.id),
    scopeId: text().notNull(),
    owner: integer({ mode: "boolean" }).notNull(),
    requiredVersion: integer().notNull(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.scopeId] })],
);

export const writeBudgets = sqliteTable(
  "write_budgets",
  {
    scope: text().primaryKey(),
    window: integer().notNull(),
    used: integer().notNull(),
    capacity: integer().notNull(),
  },
  (table) => [check("write_budget_exceeded", sql`${table.used} <= ${table.capacity}`)],
);

export const securityEvents = sqliteTable(
  "security_events",
  {
    userId: text()
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    id: integer().notNull(),
    kind: text().notNull(),
    createdAt: integer().notNull(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.id] })],
);

export const workspaceRecovery = sqliteTable(
  "workspace_recovery",
  {
    workspaceId: text()
      .primaryKey()
      .references(() => workspaces.id),
    ownerId: text()
      .notNull()
      .references(() => users.id),
    keyVersion: integer().notNull(),
    checkpointDigest: text().notNull(),
    recoveryVersion: integer().notNull(),
    wrappedKey: text({ mode: "json" }).$type<Envelope>().notNull(),
  },
  (t) => [index("workspace_recovery_owner").on(t.ownerId)],
);

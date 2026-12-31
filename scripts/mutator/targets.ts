export interface CriticalTarget {
  file: string;
  snippet: string;
  original: string;
  replacement: string;
  mutator?: string;
  enclosing?: boolean;
}

export const criticalTargets: CriticalTarget[] = [
  {
    "file": "packages/core/src/index.ts",
    "snippet": "a.order - b.order",
    "mutator": "ArithmeticOperator",
    "original": "a.order - b.order",
    "replacement": "a.order + b.order"
  },
  {
    "file": "packages/core/src/index.ts",
    "snippet": "if (seen.has(item.id)) continue;",
    "mutator": "ConditionalExpression",
    "original": "seen.has(item.id)",
    "replacement": "true"
  },
  {
    "file": "packages/core/src/index.ts",
    "snippet": "const target = items.find((page) => page.id === targetId)",
    "mutator": "EqualityOperator",
    "original": "page.id === targetId",
    "replacement": "page.id !== targetId"
  },
  {
    "file": "packages/core/src/index.ts",
    "snippet": "placement === \"after\"",
    "mutator": "EqualityOperator",
    "original": "placement === \"after\"",
    "replacement": "placement !== \"after\""
  },
  {
    "file": "packages/core/src/index.ts",
    "snippet": "requireValue(next) - 1",
    "mutator": "ArithmeticOperator",
    "original": "requireValue(next) - 1",
    "replacement": "requireValue(next) + 1"
  },
  {
    "file": "packages/core/src/index.ts",
    "snippet": "previous + 1",
    "mutator": "ArithmeticOperator",
    "original": "previous + 1",
    "replacement": "previous - 1"
  },
  {
    "file": "packages/core/src/index.ts",
    "snippet": "(next - previous) / 2",
    "mutator": "ArithmeticOperator",
    "original": "(next - previous) / 2",
    "replacement": "(next - previous) * 2"
  },
  {
    "file": "packages/core/src/index.ts",
    "snippet": "seen.has(parent)",
    "mutator": "ConditionalExpression",
    "original": "seen.has(parent)",
    "replacement": "true"
  },
  {
    "file": "packages/core/src/index.ts",
    "snippet": "if (!next)",
    "mutator": "ConditionalExpression",
    "original": "!next",
    "replacement": "false"
  },
  {
    "file": "packages/shared/src/primitives.ts",
    "snippet": "v: v.literal(1),",
    "mutator": "ValibotContracts",
    "original": "v.literal(1)",
    "replacement": "v.pipe(v.number(), v.finite())"
  },
  {
    "file": "packages/shared/src/primitives.ts",
    "snippet": "iv: v.pipe(b64, v.length(16))",
    "mutator": "ValibotContracts",
    "original": "v.pipe(b64, v.length(16))",
    "replacement": "b64"
  },
  {
    "file": "packages/shared/src/key-bundle.ts",
    "snippet": "memory: v.literal(65536)",
    "mutator": "ValibotContracts",
    "original": "v.literal(65536)",
    "replacement": "v.pipe(v.number(), v.finite())"
  },
  {
    "file": "packages/shared/src/key-bundle.ts",
    "snippet": "iterations: v.literal(3)",
    "mutator": "ValibotContracts",
    "original": "v.literal(3)",
    "replacement": "v.pipe(v.number(), v.finite())"
  },
  {
    "file": "packages/shared/src/key-bundle.ts",
    "snippet": "parallelism: v.literal(1)",
    "mutator": "ValibotContracts",
    "original": "v.literal(1)",
    "replacement": "v.pipe(v.number(), v.finite())"
  },
  {
    "file": "packages/crypto/src/primitives.ts",
    "snippet": "if (typeof value !== \"string\" || /[^A-Za-z0-9_-]/.test(value))",
    "mutator": "ConditionalExpression",
    "original": "typeof value !== \"string\" || /[^A-Za-z0-9_-]/.test(value)",
    "replacement": "false"
  },
  {
    "file": "packages/crypto/src/primitives.ts",
    "snippet": "if (BASE64URL.indexOf(value.charAt(value.length - 1)) & ((1 << unusedBits) - 1))",
    "mutator": "ConditionalExpression",
    "original": "BASE64URL.indexOf(value.charAt(value.length - 1)) & ((1 << unusedBits) - 1)",
    "replacement": "false"
  },
  {
    "file": "packages/crypto/src/primitives.ts",
    "snippet": "item.keyVersion === 1",
    "mutator": "ConditionalExpression",
    "original": "item.keyVersion === 1",
    "replacement": "true"
  },
  {
    "file": "packages/crypto/src/index.ts",
    "snippet": "prf.length !== 32",
    "mutator": "ConditionalExpression",
    "original": "prf.length !== 32",
    "replacement": "false"
  },
  {
    "file": "packages/crypto/src/key-history.ts",
    "snippet": "if (!(await keyHistoryDigestMatches(segment)))",
    "mutator": "ConditionalExpression",
    "original": "!(await keyHistoryDigestMatches(segment))",
    "replacement": "false"
  },
  {
    "file": "packages/crypto/src/items.ts",
    "snippet": "e.updatedAt,",
    "mutator": "SecurityAndRegex",
    "original": "e.updatedAt",
    "replacement": "0"
  },
  {
    "file": "packages/crypto/src/items.ts",
    "snippet": "e.deleted,",
    "mutator": "SecurityAndRegex",
    "original": "e.deleted",
    "replacement": "false"
  },
  {
    "file": "packages/crypto/src/index.ts",
    "snippet": "bytes.length > 5 * 1024 * 1024",
    "mutator": "EqualityOperator",
    "original": "bytes.length > 5 * 1024 * 1024",
    "replacement": "bytes.length >= 5 * 1024 * 1024"
  },
  {
    "file": "packages/crypto/src/index.ts",
    "snippet": "expected.some((n, i) => n !== actual[i])",
    "mutator": "ConditionalExpression",
    "original": "expected.length !== actual.length || expected.some((n, i) => n !== actual[i])",
    "replacement": "false",
    "enclosing": true
  },
  {
    "file": "packages/crypto/src/payload.ts",
    "snippet": "json.byteLength > MAX_ITEM_PLAINTEXT_BYTES",
    "mutator": "EqualityOperator",
    "original": "json.byteLength > MAX_ITEM_PLAINTEXT_BYTES",
    "replacement": "json.byteLength >= MAX_ITEM_PLAINTEXT_BYTES"
  },
  {
    "file": "packages/crypto/src/payload.ts",
    "snippet": "state.total > maxBytes",
    "mutator": "EqualityOperator",
    "original": "state.total > maxBytes",
    "replacement": "state.total >= maxBytes"
  },
  {
    "file": "packages/sync/src/index.ts",
    "snippet": "// Keep the verified prefix without advancing the page checkpoint.\n      await applyValidatedEvents(db, pending);",
    "mutator": "AwaitAndPromiseControl",
    "original": "await applyValidatedEvents(db, pending);",
    "replacement": ";"
  },
  {
    "file": "packages/shared/src/index.ts",
    "snippet": "m.id === m.item.revisionId",
    "mutator": "ConditionalExpression",
    "original": "m.id === m.item.revisionId",
    "replacement": "true"
  },
  {
    "file": "packages/shared/src/index.ts",
    "snippet": "e.mutationId === e.item.revisionId",
    "mutator": "ConditionalExpression",
    "original": "e.mutationId === e.item.revisionId",
    "replacement": "true"
  },
  {
    "file": "packages/shared/src/key-bundle.ts",
    "snippet": "b.vaults.some((vault) => vault.kind === \"notes\")",
    "mutator": "ConditionalExpression",
    "original": "(b.kdf === null) === Boolean(b.passkeyAccess) &&\n      b.vaults.some((vault) => vault.kind === \"notes\")",
    "replacement": "true",
    "enclosing": true
  },
  {
    "file": "packages/shared/src/key-bundle.ts",
    "snippet": "new Set(b.vaults.map((vault) => vault.id)).size === b.vaults.length",
    "mutator": "ConditionalExpression",
    "original": "new Set(b.vaults.map((vault) => vault.id)).size === b.vaults.length",
    "replacement": "true"
  },
  {
    "file": "packages/shared/src/index.ts",
    "snippet": "v.maxLength(1_000_000,",
    "mutator": "NumericBoundary",
    "original": "1_000_000",
    "replacement": "1000001"
  },
  {
    "file": "packages/shared/src/index.ts",
    "snippet": "v.pipe(v.array(encryptedItemSchema), v.maxLength(10000))",
    "mutator": "NumericBoundary",
    "original": "10000",
    "replacement": "10001"
  },
  {
    "file": "packages/storage/src/index.ts",
    "snippet": "event.version > current.version",
    "mutator": "EqualityOperator",
    "original": "event.version > current.version",
    "replacement": "event.version >= current.version"
  },
  {
    "file": "packages/storage/src/conflicts.ts",
    "snippet": "stored.item.revisionId !== event.item.revisionId",
    "mutator": "ConditionalExpression",
    "original": "event.version === stored.version &&\n    !pending &&\n    stored.item.revisionId !== event.item.revisionId",
    "replacement": "false",
    "enclosing": true
  },
  {
    "file": "packages/storage/src/index.ts",
    "snippet": "mutation.id !== event.mutationId",
    "mutator": "ConditionalExpression",
    "original": "mutation.id !== event.mutationId",
    "replacement": "true"
  },
  {
    "file": "packages/storage/src/index.ts",
    "snippet": "await this.queue.where(\"item.id\").equals(item.id).delete()",
    "mutator": "DexieAndLocksContracts",
    "original": "this.queue.where(\"item.id\").equals(item.id).delete()",
    "replacement": "this.queue.clear()"
  },
  {
    "file": "packages/storage/src/index.ts",
    "snippet": "version: previous?.version ?? 0",
    "mutator": "FallbackDrop",
    "original": "previous?.version ?? 0",
    "replacement": "0"
  },
  {
    "file": "packages/sync/src/index.ts",
    "snippet": "event.mutationId !== queued.id",
    "mutator": "ConditionalExpression",
    "original": "event.mutationId !== queued.id",
    "replacement": "false"
  },
  {
    "file": "packages/sync/src/index.ts",
    "snippet": "event.item.revisionId !== queued.id",
    "mutator": "ConditionalExpression",
    "original": "event.item.revisionId !== queued.id",
    "replacement": "false"
  },
  {
    "file": "packages/sync/src/index.ts",
    "snippet": "!equalRecords(\n      v.parse(encryptedItemSchema, event.item),\n      v.parse(encryptedItemSchema, queued.item),\n    )",
    "mutator": "BooleanLiteral",
    "original": "!equalRecords(\n      v.parse(encryptedItemSchema, event.item),\n      v.parse(encryptedItemSchema, queued.item),\n    )",
    "replacement": "equalRecords(\n      v.parse(encryptedItemSchema, event.item),\n      v.parse(encryptedItemSchema, queued.item),\n    )"
  },
  {
    "file": "packages/sync/src/index.ts",
    "snippet": "event.version !== queued.baseVersion + 1",
    "mutator": "ConditionalExpression",
    "original": "event.version !== queued.baseVersion + 1",
    "replacement": "false"
  },
  {
    "file": "packages/storage/src/conflicts.ts",
    "snippet": "version < floor",
    "mutator": "ConditionalExpression",
    "original": "version < floor",
    "replacement": "false",
    "enclosing": true
  },
  {
    "file": "packages/sync/src/index.ts",
    "snippet": "remote.id !== mutation.item.id",
    "mutator": "ConditionalExpression",
    "original": "remote.id !== mutation.item.id",
    "replacement": "false"
  },
  {
    "file": "packages/sync/src/index.ts",
    "snippet": "remote.vaultId !== mutation.item.vaultId",
    "mutator": "ConditionalExpression",
    "original": "remote.vaultId !== mutation.item.vaultId",
    "replacement": "false"
  },
  {
    "file": "packages/sync/src/index.ts",
    "snippet": "page.cursor < cursor",
    "mutator": "ConditionalExpression",
    "original": "page.cursor < cursor",
    "replacement": "false"
  },
  {
    "file": "packages/sync/src/index.ts",
    "snippet": "page.cursor !== (page.events.at(-1)?.cursor ?? cursor)",
    "mutator": "ConditionalExpression",
    "original": "page.cursor !== (page.events.at(-1)?.cursor ?? cursor)",
    "replacement": "false"
  },
  {
    "file": "packages/sync/src/index.ts",
    "snippet": "event.cursor <= previous",
    "mutator": "ConditionalExpression",
    "original": "event.cursor <= previous",
    "replacement": "false"
  },
  {
    "file": "packages/sync/src/index.ts",
    "snippet": "event.cursor > page.cursor",
    "mutator": "ConditionalExpression",
    "original": "event.cursor > page.cursor",
    "replacement": "false"
  },
  {
    "file": "packages/sync/src/index.ts",
    "snippet": "locks.request(\"veylo-sync\", run)",
    "mutator": "DexieAndLocksContracts",
    "original": "locks.request(\"veylo-sync\", run)",
    "replacement": "run()"
  },
  {
    "file": "packages/api-client/src/transport.ts",
    "snippet": "credentials: \"same-origin\"",
    "mutator": "StringLiteral",
    "original": "\"same-origin\"",
    "replacement": "\"\""
  },
  {
    "file": "packages/api-client/src/transport.ts",
    "snippet": "cache: \"no-store\"",
    "mutator": "StringLiteral",
    "original": "\"no-store\"",
    "replacement": "\"\""
  },
  {
    "file": "packages/api-client/src/transport.ts",
    "snippet": "if (!result.response.ok)",
    "mutator": "ConditionalExpression",
    "original": "!result.response.ok",
    "replacement": "false"
  },
  {
    "file": "packages/api-client/src/index.ts",
    "snippet": "v.parse(pullSchema, await request(path))",
    "mutator": "ValibotContracts",
    "original": "v.parse(pullSchema, await request(path))",
    "replacement": "await request(path)"
  },
  {
    "file": "packages/api-client/src/index.ts",
    "snippet": "v.parse(eventSchema, await request(\"/sync\", mutation))",
    "mutator": "ValibotContracts",
    "original": "v.parse(eventSchema, await request(\"/sync\", mutation))",
    "replacement": "await request(\"/sync\", mutation)"
  },
  {
    "file": "apps/api/src/context.ts",
    "snippet": "c.req.header(\"Origin\") !== c.env.APP_ORIGIN",
    "mutator": "ConditionalExpression",
    "original": "c.req.header(\"Origin\") !== c.env.APP_ORIGIN",
    "replacement": "false"
  },
  {
    "file": "apps/api/src/context.ts",
    "snippet": "c.req.header(\"X-Veylo-Request\") !== \"1\"",
    "mutator": "ConditionalExpression",
    "original": "c.req.header(\"X-Veylo-Request\") !== \"1\"",
    "replacement": "false"
  },
  {
    "file": "apps/api/src/context.ts",
    "snippet": "Date.now() - currentSession(c).reauthAt >= REAUTH_LIFETIME",
    "mutator": "EqualityOperator",
    "original": "Date.now() - currentSession(c).reauthAt >= REAUTH_LIFETIME",
    "replacement": "Date.now() - currentSession(c).reauthAt > REAUTH_LIFETIME"
  },
  {
    "file": "apps/api/src/auth/session-middleware.ts",
    "snippet": "row.device.status === \"revoked\"",
    "mutator": "ConditionalExpression",
    "original": "row.device.status === \"revoked\"",
    "replacement": "false"
  },
  {
    "file": "apps/api/src/account/key-update.ts",
    "snippet": "current.bundleVersion !== input.baseVersion",
    "mutator": "ConditionalExpression",
    "original": "current.bundleVersion !== input.baseVersion",
    "replacement": "false"
  },
  {
    "file": "apps/api/src/account/key-update-validation.ts",
    "snippet": "next.id === userId",
    "mutator": "ConditionalExpression",
    "original": "next.id === userId",
    "replacement": "true"
  },
  {
    "file": "apps/api/src/account/key-update-validation.ts",
    "snippet": "n.id === vault.id",
    "mutator": "ConditionalExpression",
    "original": "n.id === vault.id",
    "replacement": "true"
  },
  {
    "file": "apps/api/src/account/key-update-validation.ts",
    "snippet": "n.keyVersion <= vault.keyVersion + allowedVaultAdvance",
    "mutator": "ConditionalExpression",
    "original": "n.keyVersion <= vault.keyVersion + allowedVaultAdvance",
    "replacement": "true"
  },
  {
    "file": "apps/api/src/auth/auth-assertion.ts",
    "snippet": "ch.sessionId !== sessionId",
    "mutator": "ConditionalExpression",
    "original": "ch.sessionId !== sessionId",
    "replacement": "false"
  },
  {
    "file": "apps/api/src/auth/auth-assertion.ts",
    "snippet": "credentialUserId !== ch.userId",
    "mutator": "ConditionalExpression",
    "original": "credentialUserId !== ch.userId",
    "replacement": "false"
  },
  {
    "file": "apps/api/src/auth/auth-assertion.ts",
    "snippet": "if (!result.verified)",
    "mutator": "ConditionalExpression",
    "original": "!result.verified",
    "replacement": "false"
  },
  {
    "file": "apps/api/src/auth/auth-session.ts",
    "snippet": "if (!rotated)",
    "mutator": "ConditionalExpression",
    "original": "!rotated",
    "replacement": "false"
  },
  {
    "file": "apps/api/src/auth/auth-session.ts",
    "snippet": "if (!device || device.status === \"revoked\" || device.status === \"rejected\")",
    "mutator": "ConditionalExpression",
    "original": "device.status === \"revoked\"",
    "replacement": "false"
  },
  {
    "file": "apps/api/src/devices/device-proof.ts",
    "snippet": "proof.deviceId !== params.expectedDeviceId",
    "mutator": "ConditionalExpression",
    "original": "proof.deviceId !== params.expectedDeviceId",
    "replacement": "false"
  },
  {
    "file": "apps/api/src/devices/device-proof.ts",
    "snippet": "if (!valid) throw new HTTPException",
    "mutator": "ConditionalExpression",
    "original": "!valid",
    "replacement": "false"
  },
  {
    "file": "apps/api/src/devices/device-proof.ts",
    "snippet": "grant.accessKeyVersion !== params.expectedAccessKeyVersion",
    "mutator": "ConditionalExpression",
    "original": "grant.accessKeyVersion !== params.expectedAccessKeyVersion",
    "replacement": "false"
  },
  {
    "file": "apps/api/src/devices/device-approval.ts",
    "snippet": "body.targetKeyFingerprint !== target.keyFingerprint",
    "mutator": "ConditionalExpression",
    "original": "body.targetKeyFingerprint !== target.keyFingerprint",
    "replacement": "false"
  },
  {
    "file": "apps/api/src/devices/device-recovery.ts",
    "snippet": "if (!ok) throw new HTTPException(400, { message: \"RECOVERY_KEY_INVALID\" });\n  return {\n    enrollment:",
    "mutator": "ConditionalExpression",
    "original": "!ok",
    "replacement": "false"
  },
  {
    "file": "apps/api/src/sync/attachment-routes.ts",
    "snippet": "asset.id !== id",
    "mutator": "ConditionalExpression",
    "original": "asset.id !== id",
    "replacement": "false"
  },
  {
    "file": "apps/api/src/sync/attachment-routes.ts",
    "snippet": "onlyIf: { etagDoesNotMatch: \"*\" }",
    "mutator": "ObjectLiteral",
    "original": "{ etagDoesNotMatch: \"*\" }",
    "replacement": "{}"
  },
  {
    "file": "packages/db/src/accounts.ts",
    "snippet": "gt(challenges.expiresAt, Date.now())",
    "mutator": "DrizzlePredicates",
    "original": "Date.now()",
    "replacement": "Date.now() - 1"
  },
  {
    "file": "packages/db/src/accounts.ts",
    "snippet": "eq(challenges.purpose, purpose)",
    "mutator": "DrizzlePredicates",
    "original": "eq(challenges.purpose, purpose)",
    "replacement": "undefined"
  },
  {
    "file": "packages/db/src/sessions.ts",
    "snippet": "eq(sessions.id, hash), liveSession",
    "mutator": "DrizzlePredicates",
    "original": "liveSession",
    "replacement": "undefined"
  },
  {
    "file": "packages/db/src/accounts.ts",
    "snippet": "eq(passkeys.counter, old)",
    "mutator": "DrizzlePredicates",
    "original": "eq(passkeys.counter, old)",
    "replacement": "undefined"
  },
  {
    "file": "packages/db/src/passkey-accounts.ts",
    "snippet": "eq(users.bundleVersion, baseVersion),\n            this.authorized(userId)",
    "mutator": "DrizzlePredicates",
    "original": "eq(users.bundleVersion, baseVersion)",
    "replacement": "undefined"
  },
  {
    "file": "packages/db/src/accounts.ts",
    "snippet": "eq(devices.userId, userId), eq(devices.tokenHash, hash)",
    "mutator": "DrizzlePredicates",
    "original": "eq(devices.userId, userId)",
    "replacement": "undefined"
  },
  {
    "file": "packages/db/src/accounts.ts",
    "snippet": "status !== \"revoked\"",
    "mutator": "ConditionalExpression",
    "original": "status !== \"revoked\"",
    "replacement": "true"
  },
  {
    "file": "packages/db/src/accounts.ts",
    "snippet": "status === \"pending\"",
    "mutator": "ConditionalExpression",
    "original": "action !== \"approve\" || status === \"pending\"",
    "replacement": "true",
    "enclosing": true
  },
  {
    "file": "packages/db/src/accounts.ts",
    "snippet": "eq(devices.status, current.status)",
    "mutator": "DrizzlePredicates",
    "original": "eq(devices.status, current.status)",
    "replacement": "undefined"
  },
  {
    "file": "packages/db/src/accounts.ts",
    "snippet": "if (action === \"revoke\")",
    "mutator": "ConditionalExpression",
    "original": "action === \"revoke\"",
    "replacement": "false"
  },
  {
    "file": "packages/db/src/index.ts",
    "snippet": "mutation.baseVersion + 1",
    "mutator": "NumericBoundary",
    "original": "1",
    "replacement": "2"
  },
  {
    "file": "packages/db/src/index.ts",
    "snippet": "coalesce(previous.version, 0) = ${mutation.baseVersion}",
    "mutator": "SqlTemplatePredicates",
    "original": "coalesce(previous.version, 0) = ${mutation.baseVersion}",
    "replacement": "1 = 1"
  },
  {
    "file": "packages/db/src/index.ts",
    "snippet": "previous.user_id = v.user_id and previous.vault_id = v.id",
    "mutator": "SqlTemplatePredicates",
    "original": "previous.user_id = v.user_id and previous.vault_id = v.id",
    "replacement": "1 = 1"
  },
  {
    "file": "packages/db/src/index.ts",
    "snippet": "Number(rows.at(-1)?.checkpoint) > last",
    "mutator": "EqualityOperator",
    "original": "Number(rows.at(-1)?.checkpoint) > last",
    "replacement": "Number(rows.at(-1)?.checkpoint) >= last"
  },
  {
    "file": "packages/db/src/index.ts",
    "snippet": "state.checkpoint === null || (filter && state.checkpoint !== cursor)",
    "mutator": "ConditionalExpression",
    "original": "state.checkpoint === null || (filter && state.checkpoint !== cursor)",
    "replacement": "false"
  },
  {
    "file": "packages/db/src/index.ts",
    "snippet": "JSON.stringify(event.item) !== JSON.stringify(mutation.item)",
    "mutator": "ConditionalExpression",
    "original": "JSON.stringify(event.item) !== JSON.stringify(mutation.item)",
    "replacement": "false"
  },
  {
    "file": "apps/web/src/application/pages/page-pending-counts.client.ts",
    "snippet": "await currentWrites.catch(() => {});",
    "mutator": "AwaitAndPromiseControl",
    "original": "currentWrites.catch(() => {})",
    "replacement": "currentWrites"
  },
  {
    "file": "apps/web/src/application/pages/page-documents.client.ts",
    "snippet": "page && !requireValue(runtime.crdt).pageDeleted(page)",
    "mutator": "SecurityAndRegex",
    "original": "!requireValue(runtime.crdt).pageDeleted(page)",
    "replacement": "true"
  },
  {
    "file": "apps/web/src/application/account/vault-account-keys.client.ts",
    "snippet": "if (version < localVersion)",
    "mutator": "ConditionalExpression",
    "original": "version < localVersion",
    "replacement": "false"
  },
  {
    "file": "apps/web/src/application/attachments/attachment-validation.client.ts",
    "snippet": "if (asset.id !== id)",
    "mutator": "ConditionalExpression",
    "original": "asset.id !== id",
    "replacement": "false"
  },
  {
    "file": "apps/web/src/application/pages/vault-history.client.ts",
    "snippet": "if (choice === \"remote\") return",
    "mutator": "ConditionalExpression",
    "original": "choice === \"remote\"",
    "replacement": "true"
  },
  {
    "file": "apps/web/src/application/backup/backup-pages.client.ts",
    "snippet": "if (await db.items.get(item.id)) continue;",
    "mutator": "ConditionalExpression",
    "original": "await db.items.get(item.id)",
    "replacement": "false"
  },
  {
    "file": "apps/web/src/application/backup/backup.client.ts",
    "snippet": "(?:veylo-file:|#file=)",
    "mutator": "SecurityAndRegex",
    "original": "/(?:veylo-file:|#file=)([0-9a-f-]{36})/g",
    "replacement": "/veylo-file:([0-9a-f-]{36})/g",
    "enclosing": true
  },
  {
    "file": "packages/shared/src/index.ts",
    "snippet": "version: v.pipe(v.number(), v.safeInteger(), v.minValue(0))",
    "mutator": "ValibotContracts",
    "original": "v.pipe(v.number(), v.safeInteger(), v.minValue(0))",
    "replacement": "v.pipe(v.number(), v.minValue(0))"
  },
  {
    "file": "apps/web/src/application/account/vault-account-session.client.ts",
    "snippet": "bound !== session.userId",
    "mutator": "ConditionalExpression",
    "original": "bound && bound !== session.userId",
    "replacement": "false",
    "enclosing": true
  },
  {
    "file": "packages/storage/src/index.ts",
    "snippet": "bundle.id !== this.accountId",
    "mutator": "ConditionalExpression",
    "original": "bundle && this.accountId && bundle.id !== this.accountId",
    "replacement": "false",
    "enclosing": true
  },
  {
    "file": "apps/web/src/application/account/vault-account-auth.client.ts",
    "snippet": "if (!connected.approved) return;",
    "mutator": "ConditionalExpression",
    "original": "!connected.approved",
    "replacement": "false"
  },
  {
    "file": "apps/web/src/application/notion-import/notion-import.client.ts",
    "snippet": "parts.includes(\"..\")",
    "mutator": "ConditionalExpression",
    "original": "parts.includes(\"..\")",
    "replacement": "false"
  },
  {
    "file": "apps/web/src/application/notion-import/notion-import.client.ts",
    "snippet": "depth > 3",
    "mutator": "NumericBoundary",
    "original": "3",
    "replacement": "4"
  },
  {
    "file": "apps/web/src/application/notion-import/notion-import.client.ts",
    "snippet": "row.length >= 100",
    "mutator": "EqualityOperator",
    "original": "row.length >= 100",
    "replacement": "row.length > 100"
  },
  {
    "file": "apps/web/src/application/notion-import/notion-import.client.ts",
    "snippet": "if (value || state.mode === \"closed\")",
    "mutator": "ConditionalExpression",
    "original": "value || state.mode === \"closed\"",
    "replacement": "false"
  },
  {
    "file": "apps/web/src/application/notion-import/notion-import.client.ts",
    "snippet": "512 * 1024",
    "mutator": "NumericBoundary",
    "original": "512 * 1024",
    "replacement": "512 * 1024 + 1"
  },
  {
    "file": "apps/api/src/workspaces/workspace-access.ts",
    "snippet": "vault?.kind !== \"workspace\" || vault.userId !== userId || vault.deleted",
    "mutator": "ConditionalExpression",
    "original": "vault?.kind !== \"workspace\" || vault.userId !== userId || vault.deleted",
    "replacement": "false"
  },
  {
    "file": "apps/api/src/workspaces/workspace-sharing.ts",
    "snippet": "!vault || vault.userId !== userId || vault.kind !== \"workspace\" || vault.deleted",
    "mutator": "ConditionalExpression",
    "original": "!vault || vault.userId !== userId || vault.kind !== \"workspace\" || vault.deleted",
    "replacement": "false"
  },
  {
    "file": "apps/api/src/workspaces/workspace-rotation.ts",
    "snippet": "device.status !== \"approved\"",
    "mutator": "ConditionalExpression",
    "original": "device.status !== \"approved\"",
    "replacement": "false"
  },
  {
    "file": "packages/auth/src/index.ts",
    "snippet": "await crypto.subtle.digest(\"SHA-256\", new TextEncoder().encode(value))",
    "mutator": "MissingAwait",
    "original": "await crypto.subtle.digest(\"SHA-256\", new TextEncoder().encode(value))",
    "replacement": "crypto.subtle.digest(\"SHA-256\", new TextEncoder().encode(value))"
  },
  {
    "file": "apps/api/src/auth/auth-rate-limit.ts",
    "snippet": "if (blocked)",
    "mutator": "ConditionalExpression",
    "original": "blocked",
    "replacement": "false"
  },
  {
    "file": "apps/api/src/auth/passkey-unlock.ts",
    "snippet": "!access || !nextAccess",
    "mutator": "ConditionalExpression",
    "original": "!access || !nextAccess",
    "replacement": "false"
  },
  {
    "file": "apps/api/src/auth/device-cookie.ts",
    "snippet": "if (tokens.length >= MAX_DEVICE_TOKENS)",
    "mutator": "EqualityOperator",
    "original": "tokens.length >= MAX_DEVICE_TOKENS",
    "replacement": "tokens.length > MAX_DEVICE_TOKENS"
  },
  {
    "file": "apps/api/src/auth/turnstile.ts",
    "snippet": "c.env.TURNSTILE_SECRET_KEY === \"1x0000000000000000000000000000000AA\"",
    "mutator": "ConditionalExpression",
    "original": "c.env.TURNSTILE_SECRET_KEY === \"1x0000000000000000000000000000000AA\"",
    "replacement": "false"
  },
  {
    "file": "apps/api/src/devices/device-grant.ts",
    "snippet": "const device = await db.deviceById(userId, deviceId);\n  if (!device || device.status !== \"approved\")",
    "mutator": "ConditionalExpression",
    "original": "!device || device.status !== \"approved\"",
    "replacement": "false"
  },
  {
    "file": "apps/api/src/devices/device-approval-requests.ts",
    "snippet": "if (!row?.receipt)",
    "mutator": "ConditionalExpression",
    "original": "!row?.receipt",
    "replacement": "false"
  },
  {
    "file": "apps/api/src/sync/page-room-mutation.ts",
    "snippet": "!vault || vault.deleted || ![\"notes\", \"workspace\"].includes(vault.kind)",
    "mutator": "ConditionalExpression",
    "original": "!vault || vault.deleted || ![\"notes\", \"workspace\"].includes(vault.kind)",
    "replacement": "false"
  },
  {
    "file": "apps/api/src/sync/page-room-protocol.ts",
    "snippet": "if (error instanceof HTTPException) return error.status;",
    "mutator": "ConditionalExpression",
    "original": "error instanceof HTTPException",
    "replacement": "false"
  },
  {
    "file": "apps/api/src/sync/sync-routes.ts",
    "snippet": "c.req.path === \"/api/sync\"",
    "mutator": "EqualityOperator",
    "original": "c.req.path === \"/api/sync\"",
    "replacement": "c.req.path !== \"/api/sync\""
  },
  {
    "file": "apps/api/src/sync/sync-socket.ts",
    "snippet": "workspaceId && pageId !== scopeRoom",
    "mutator": "ConditionalExpression",
    "original": "workspaceId && pageId !== scopeRoom",
    "replacement": "false"
  },
  {
    "file": "packages/crypto/src/device-approval.ts",
    "snippet": "approver.id === request.targetDeviceId ||\n    grant.approverKind !== \"device\" ||\n    grant.approverDeviceId !== approver.id ||\n    grant.targetDeviceId !== request.targetDeviceId ||\n    keys.bundle.id !== request.userId ||\n    !keys.bundle.passkeyAccess ||\n    (keys.bundle.passkeyAccess.keyVersion ?? 1) !== grant.accessKeyVersion",
    "mutator": "ConditionalExpression",
    "original": "approver.id === request.targetDeviceId ||\n    grant.approverKind !== \"device\" ||\n    grant.approverDeviceId !== approver.id ||\n    grant.targetDeviceId !== request.targetDeviceId ||\n    keys.bundle.id !== request.userId ||\n    !keys.bundle.passkeyAccess ||\n    (keys.bundle.passkeyAccess.keyVersion ?? 1) !== grant.accessKeyVersion",
    "replacement": "false"
  },
  {
    "file": "packages/crypto/src/device-keys.ts",
    "snippet": "await crypto.subtle.digest(\"SHA-256\", encoder.encode(transcript))",
    "mutator": "MissingAwait",
    "original": "await crypto.subtle.digest(\"SHA-256\", encoder.encode(transcript))",
    "replacement": "crypto.subtle.digest(\"SHA-256\", encoder.encode(transcript))"
  },
  {
    "file": "packages/crypto/src/workspace-recovery.ts",
    "snippet": "bundle.id !== ownerId ||\n    !(await verifyHistoricalCheckpoint(checkpoint)) ||\n    (await workspaceCheckpointDigest(checkpoint)) !== confirmedDigest",
    "mutator": "ConditionalExpression",
    "original": "bundle.id !== ownerId ||\n    !(await verifyHistoricalCheckpoint(checkpoint)) ||\n    (await workspaceCheckpointDigest(checkpoint)) !== confirmedDigest",
    "replacement": "false"
  },
  {
    "file": "packages/crypto/src/workspace-admission.ts",
    "snippet": "if (!offerCurrent(parsed, Date.now()) || userId === parsed.ownerId)",
    "mutator": "ConditionalExpression",
    "original": "!offerCurrent(parsed, Date.now()) || userId === parsed.ownerId",
    "replacement": "false"
  },
  {
    "file": "packages/crypto/src/workspace-grants.ts",
    "snippet": "if (!validSig)",
    "mutator": "ConditionalExpression",
    "original": "!validSig",
    "replacement": "false"
  },
  {
    "file": "packages/crypto/src/pq-suite.ts",
    "snippet": "if (publicKey.length !== 1952 + 32 || signature.length !== 3309 + 64 || context.length > 255)",
    "mutator": "ConditionalExpression",
    "original": "publicKey.length !== 1952 + 32 || signature.length !== 3309 + 64 || context.length > 255",
    "replacement": "true"
  },
  {
    "file": "packages/crypto/src/vault-access.ts",
    "snippet": "const recovery = await recoveryWrappingKey(recoveryKey);\n  return accessKeyBytes",
    "mutator": "MissingAwait",
    "original": "await recoveryWrappingKey(recoveryKey)",
    "replacement": "recoveryWrappingKey(recoveryKey)"
  },
  {
    "file": "packages/db/src/authorization.ts",
    "snippet": "write ? sql`and m.role = 'editor'`",
    "mutator": "ConditionalExpression",
    "original": "write",
    "replacement": "false"
  },
  {
    "file": "packages/db/src/auth-rate-limits.ts",
    "snippet": "if (keyHashes.length === 0) return false;",
    "mutator": "ConditionalExpression",
    "original": "keyHashes.length === 0",
    "replacement": "true"
  },
  {
    "file": "packages/db/src/device-revocation-queries.ts",
    "snippet": "{ rotationPending: true }",
    "mutator": "ObjectLiteral",
    "original": "{ rotationPending: true }",
    "replacement": "{}"
  },
  {
    "file": "packages/db/src/workspace-grants.ts",
    "snippet": "if (vaultUpdate.meta.changes === 0)",
    "mutator": "ConditionalExpression",
    "original": "vaultUpdate.meta.changes === 0",
    "replacement": "false"
  }
];

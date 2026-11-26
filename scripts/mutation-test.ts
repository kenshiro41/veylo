import { readFileSync, writeFileSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path"; // Targeted semantic mutations, not an exhaustive Stryker score. No production changes survive a run.
import { z } from "zod";
const testReportSchema = z.object({
  success: z.boolean(),
  numFailedTests: z.number(),
  numTotalTests: z.number(),
  numRuntimeErrorTestSuites: z.number().optional(),
});
const groups: [string, string, [string, string][]][] = [
  [
    "packages/core/src/index.ts",
    "packages/core/src/core.test.ts",
    [
      ["a.order - b.order", "b.order - a.order"],
      ["if (seen.has(item.id)) continue;", "if (true) continue;"],
      [
        "const target = items.find((page) => page.id === targetId)",
        "const target = items.find((page) => page.id !== targetId)",
      ],
      ['placement === "after"', 'placement === "before"'],
      ["requireValue(next) - 1", "requireValue(next) + 1"],
      ["previous + 1", "previous - 1"],
      ["(next - previous) / 2", "(next - previous) * 2"],
      ["seen.has(parent)", "true"],
      ["if (!next)", "if (false)"],
    ],
  ],
  [
    "packages/shared/src/primitives.ts",
    "packages/crypto/src/crypto",
    [
      ["v: z.literal(1),", "v: z.number(),"],
      ["iv: b64.length(16)", "iv: b64"],
    ],
  ],
  [
    "packages/shared/src/index.ts",
    "packages/crypto/src/crypto",
    [
      ["memory: z.literal(65536)", "memory: z.number()"],
      ["iterations: z.literal(3)", "iterations: z.number()"],
      ["parallelism: z.literal(1)", "parallelism: z.number()"],
    ],
  ],
  [
    "packages/crypto/src/primitives.ts",
    "packages/crypto/src/crypto",
    [
      ["salt.length !== 16", "false"],
      ["item.keyVersion === 1", "true"],
    ],
  ],
  [
    "packages/crypto/src/index.ts",
    "packages/crypto/src/crypto",
    [
      ["password.length < 12", "password.length < 11"],
      ["e.updatedAt,", "0,"],
      ["e.deleted,", "false,"],
      ["bytes.length > 5 * 1024 * 1024", "bytes.length >= 5 * 1024 * 1024"],
      ["expected.some((n, i) => n !== actual[i])", "false"],
    ],
  ],
  [
    "packages/crypto/src/payload.ts",
    "packages/crypto/src/payload.test.ts",
    [
      ["json.byteLength > MAX_ITEM_PLAINTEXT_BYTES", "json.byteLength >= MAX_ITEM_PLAINTEXT_BYTES"],
      ["state.total > maxBytes", "state.total >= maxBytes"],
    ],
  ],
  [
    "packages/sync/src/index.ts",
    "packages/sync/src/sync-batch-recovery.test.ts",
    [
      [
        "// Keep the verified prefix without advancing the page checkpoint.\n      await applyValidatedEvents(db, pending);",
        "// Discard the verified prefix on failure.",
      ],
    ],
  ],
  [
    "packages/shared/src/index.ts",
    "packages/shared/src/shared.test.ts",
    [
      ["m.id === m.item.revisionId", "true"],
      ["e.mutationId === e.item.revisionId", "true"],
      ['b.vaults.some((v) => v.kind === "notes")', "true"],
      ["new Set(b.vaults.map((v) => v.id)).size === b.vaults.length", "true"],
      ["b64.max(1_000_000,", "b64.max(1_000_001,"],
      ["z.array(encryptedItemSchema).max(10000)", "z.array(encryptedItemSchema).max(10001)"],
    ],
  ],
  [
    "packages/storage/src/index.ts",
    "packages/storage/src/storage.test.ts",
    [
      ["event.version > current.version", "event.version >= current.version"],
      ["stored.item.revisionId !== event.item.revisionId", "false"],
      ["mutation.id !== event.mutationId", "true"],
      ['await this.queue.where("item.id").equals(item.id).delete()', "await this.queue.clear()"],
      ["version: previous?.version ?? 0", "version: 0"],
    ],
  ],
  [
    "packages/sync/src/index.ts",
    "packages/sync/src/sync",
    [
      ["event.mutationId !== queued.id", "false"],
      ["event.item.revisionId !== queued.id", "false"],
      ["event.item.id !== queued.item.id", "false"],
      ["event.version !== queued.baseVersion + 1", "false"],
      ["conflict.version < local.version", "false"],
      ["remote.id !== mutation.item.id", "false"],
      ["remote.vaultId !== mutation.item.vaultId", "false"],
      ["page.cursor < cursor", "false"],
      ["page.cursor !== (page.events.at(-1)?.cursor ?? cursor)", "false"],
      ["event.cursor <= currentCursor", "false"],
      ["event.cursor > page.cursor", "false"],
      ['locks.request("veylo-sync", run)', "run()"],
    ],
  ],
  [
    "packages/api-client/src/transport.ts",
    "packages/api-client/src/api-client.test.ts",
    [
      ['credentials: "same-origin"', 'credentials: "omit"'],
      ['cache: "no-store"', 'cache: "default"'],
      ["if (!response.ok)", "if (false)"],
    ],
  ],
  [
    "packages/api-client/src/index.ts",
    "packages/api-client/src/api-client.test.ts",
    [
      ["pullSchema.parse(await request(path))", "await request(path)"],
      ['eventSchema.parse(await request("/sync", mutation))', 'await request("/sync", mutation)'],
    ],
  ],
  [
    "apps/api/src/context.ts",
    "apps/api/src/api",
    [
      ['c.req.header("Origin") !== c.env.APP_ORIGIN', "false"],
      ['c.req.header("X-Veylo-Request") !== "1"', "false"],
      [
        "Date.now() - currentSession(c).reauthAt > REAUTH_LIFETIME",
        "Date.now() - currentSession(c).reauthAt >= REAUTH_LIFETIME",
      ],
    ],
  ],
  ["apps/api/src/index.ts", "apps/api/src/api", [['row.device.status === "revoked"', "false"]]],
  [
    "apps/api/src/account-routes.ts",
    "apps/api/src/api-accounts.test.ts",
    [
      ["current.bundleVersion !== input.baseVersion", "false"],
      ["next.id === userId", "true"],
      ["n.id === v.id", "true"],
      ["n.keyVersion <= v.keyVersion + 1", "true"],
    ],
  ],
  [
    "apps/api/src/auth-routes.ts",
    "apps/api/src/api",
    [
      ["ch.sessionId !== sessionId", "false"],
      ["credentialUserId !== ch.userId", "false"],
      ["if (!result.verified)", "if (false)"],
      [
        'if (!updated) throw new HTTPException(409, { message: "AUTH_RETRY" });\n  if (!device.signPublicKey)',
        'if (false) throw new HTTPException(409, { message: "AUTH_RETRY" });\n  if (!device.signPublicKey)',
      ],
      ['if (!device || device.status === "revoked" || device.status === "rejected")', "if (!device)"],
    ],
  ],
  [
    "apps/api/src/device-proof.ts",
    "apps/api/src/api-device-keys.test.ts",
    [
      ["proof.deviceId !== params.expectedDeviceId", "false"],
      ["if (!valid) throw new HTTPException", "if (false) throw new HTTPException"],
      ["grant.accessKeyVersion !== params.expectedAccessKeyVersion", "false"],
    ],
  ],
  [
    "apps/api/src/device-routes.ts",
    "apps/api/src/api",
    [
      ["body.targetKeyFingerprint !== target.keyFingerprint", "false"],
      [
        'if (!ok) throw new HTTPException(400, { message: "RECOVERY_KEY_INVALID" });\n  return {\n    device,',
        'if (false) throw new HTTPException(400, { message: "RECOVERY_KEY_INVALID" });\n  return {\n    device,',
      ],
    ],
  ],
  [
    "apps/api/src/sync-routes.ts",
    "apps/api/src/api",
    [
      ["asset.id !== id", "false"],
      ['onlyIf: { etagDoesNotMatch: "*" }', "onlyIf: {}"],
    ],
  ],
  [
    "packages/db/src/accounts.ts",
    "packages/db/src/db",
    [
      ["gt(challenges.expiresAt, Date.now())", "gt(challenges.expiresAt, Date.now() - 1)"],
      ["eq(challenges.purpose, purpose)", "eq(challenges.id, hash)"],
      [
        "eq(sessions.id, hash), gt(sessions.expiresAt, Date.now())",
        "eq(sessions.id, hash), gt(sessions.expiresAt, Date.now() - 1)",
      ],
      ["eq(passkeys.counter, old)", "eq(passkeys.id, id)"],
      [
        "eq(users.bundleVersion, baseVersion),\n            this.authorized(userId)",
        "eq(users.id, userId),\n            this.authorized(userId)",
      ],
      [
        "eq(devices.userId, userId), eq(devices.tokenHash, hash)",
        "eq(devices.id, devices.id), eq(devices.tokenHash, hash)",
      ],
      ['status !== "revoked"', "true"],
      ['status === "pending"', "true"],
      ["eq(devices.status, current.status)", "eq(devices.id, id)"],
      ['if (action === "revoke")', "if (false)"],
    ],
  ],
  [
    "packages/db/src/index.ts",
    "packages/db/src/db",
    [
      ["mutation.baseVersion + 1", "mutation.baseVersion + 2"],
      ["coalesce(previous.version, 0) = ${mutation.baseVersion}", "1 = 1"],
      [
        "previous.user_id = v.user_id and previous.vault_id = v.id",
        "1 = 1",
      ],
      ["Number(rows.at(-1)?.checkpoint) > last", "Number(rows.at(-1)?.checkpoint) >= last"],
      ["state.checkpoint === null || (filter && state.checkpoint !== cursor)", "false"],
      ["JSON.stringify(event.item) !== JSON.stringify(mutation.item)", "false"],
    ],
  ],
  [
    "apps/web/src/application/pages/vault-reading.client.ts",
    "tests/vault",
    [
      ["await currentWrites.catch(() => {});", "await currentWrites;"],
      ["page && !requireValue(this.runtime.crdt).pageDeleted(page)", "page"],
    ],
  ],
  [
    "apps/web/src/application/account/vault-account.client.ts",
    "tests/vault",
    [["if (version < localVersion)", "if (false)"]],
  ],
  [
    "apps/web/src/application/attachments/attachment-validation.client.ts",
    "tests/vault-attachment-recovery.test.ts",
    [["if (asset.id !== id)", "if (false)"]],
  ],
  [
    "apps/web/src/application/pages/vault-history.client.ts",
    "tests/vault",
    [['if (choice === "remote") return', "if (true) return"]],
  ],
  [
    "apps/web/src/application/backup/backup.client.ts",
    "tests/vault",
    [
      ["if (!(await db.items.get(item.id)))", "if (true)"],
      ["(?:veylo-file:|#file=)", "veylo-file:"],
    ],
  ],
  [
    "packages/shared/src/index.ts",
    "packages/shared/src/shared.test.ts",
    [["version: z.number().int().nonnegative()", "version: z.number().nonnegative()"]],
  ],
  [
    "apps/web/src/application/account/vault-account.client.ts",
    "apps/web/src/application/account/vault-auth",
    [
      ["bound !== session.userId", "false"],
      ["bundle.id !== session.userId", "false"],
      ["if (!connected.approved) return;", "if (false) return;"],
    ],
  ],
  [
    "apps/web/src/application/notion-import/notion-import.client.ts",
    "tests/notion-import.test.ts",
    [
      ['parts.includes("..")', "false"],
      ["depth > 3", "depth > 4"],
      ["row.length >= 100", "row.length > 100"],
      ['if (value || state.mode === "closed")', "if (false)"],
      ["512 * 1024", "512 * 1024 + 1"],
    ],
  ],
];
const directory = resolve("mutation-results");
const equivalentReason = (file: string, from: string) => {
  if (file === "packages/storage/src/index.ts" && from === "mutation.id !== event.mutationId")
    return "For reachable store states, a queued mutation is the current revision. If its ID matches the event, the following revision comparison already prevents a conflict.";
  if (
    file === "packages/sync/src/index.ts" &&
    (from === "event.item.revisionId !== queued.id" || from === "event.item.id !== queued.item.id")
  )
    return "The following canonical encrypted-item comparison still rejects mismatched item and revision IDs. LocalStore.save sets the queued mutation ID to its item's revision ID.";
  if (
    file === "apps/web/src/application/account/vault-account.client.ts" &&
    from === "if (!connected.approved) return;"
  )
    return "connect stores session.approved in state before calling syncNow, which independently refuses to sync an unapproved device.";
};
async function run(test: string | undefined, name: string) {
  const report = resolve(directory, `${name}.json`);
  await rm(report, { force: true });
  const child = Bun.spawn(
    [
      process.execPath,
      "scripts/run.ts",
      "test",
      ...(test ? [test] : []),
      "--browser.screenshotFailures=false",
      "--reporter=json",
      `--outputFile=${report}`,
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  const timeout = { expired: false };
  const timer = setTimeout(() => {
    timeout.expired = true;
    child.kill("SIGTERM");
  }, test ? 60_000 : 180_000);
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  clearTimeout(timer);
  await writeFile(resolve(directory, `${name}.log`), stdout + stderr);
  if (timeout.expired) return "timeout";
  let data: z.infer<typeof testReportSchema>;
  try {
    data = testReportSchema.parse(JSON.parse(await readFile(report, "utf8")));
  } catch {
    return "error";
  }
  if (code === 0 && data.success && data.numTotalTests > 0 && data.numFailedTests === 0)
    return "survived";
  return code !== 0 &&
    !data.success &&
    data.numTotalTests > 0 &&
    data.numFailedTests > 0 &&
    !data.numRuntimeErrorTestSuites
    ? "killed"
    : "error";
}
async function requirePassingSuite(name: "baseline" | "restored") {
  const outcome = await run(undefined, name);
  if (outcome !== "survived")
    throw new Error(`Full ${name} suite failed (${outcome}): see mutation-results/${name}.log`);
}
function validateTarget(source: string, file: string, from: string) {
  const index = source.indexOf(from);
  if (index < 0) throw new Error(`Mutation target not found in ${file}: ${from}`);
  if (index !== source.lastIndexOf(from))
    throw new Error(`Mutation target is ambiguous in ${file}: ${from}`);
}
for (const [file, , changes] of groups) {
  const source = await readFile(file, "utf8");
  for (const [from] of changes) validateTarget(source, file, from);
}
if (process.argv.includes("--check")) {
  const count = groups.reduce((total, [, , changes]) => total + changes.length, 0);
  await Bun.write(Bun.stdout, `Validated ${count} mutation targets\n`);
  process.exit(0);
}
await mkdir(directory, { recursive: true });
await requirePassingSuite("baseline");
let active: { file: string; original: string; mutated: string } | undefined;
function restore() {
  if (!active) return;
  if (readFileSync(active.file, "utf8") !== active.mutated)
    throw new Error(
      `Concurrent edit detected: ${active.file}; restore manually from mutation-results/original.ts`,
    );
  writeFileSync(active.file, active.original);
  active = undefined;
}
process.once("SIGINT", () => {
  restore();
  process.exit(130);
});
process.once("SIGTERM", () => {
  restore();
  process.exit(143);
});
const results: { file: string; from: string; to: string; status: string; equivalence?: string }[] =
  [];
for (const [file, test, changes] of groups)
  for (const [from, to] of changes) {
    const original = await readFile(file, "utf8");
    validateTarget(original, file, from);
    await writeFile(resolve(directory, "original.ts"), original);
    active = { file, original, mutated: original.replace(from, to) };
    try {
      writeFileSync(file, active.mutated);
      const outcome = await run(test, `mutant-${results.length + 1}`);
      const equivalence = outcome === "survived" ? equivalentReason(file, from) : undefined;
      const status = equivalence ? "equivalent" : outcome;
      results.push({ file, from, to, status, equivalence });
      console.log(`${results.length}: ${status} ${file}: ${from} -> ${to}\n`);
    } finally {
      restore();
    }
    await writeFile(resolve(directory, "summary.json"), JSON.stringify(results, null, 2));
  }
await requirePassingSuite("restored");
const counts = Object.fromEntries(
  ["killed", "survived", "equivalent", "error", "timeout"].map((status) => [
    status,
    results.filter((r) => r.status === status).length,
  ]),
);
console.log(
  JSON.stringify(
    {
      ...counts,
      rawScore: (100 * counts.killed) / (counts.killed + counts.survived + counts.equivalent),
      scoreExcludingEquivalent: (100 * counts.killed) / (counts.killed + counts.survived),
    },
    null,
    2,
  ) + "\n",
);
if (counts.survived || counts.error || counts.timeout) process.exitCode = 1;

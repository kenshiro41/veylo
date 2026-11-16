import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

// Targeted semantic mutations, not an exhaustive Stryker score. No production changes survive a run.
const groups: [string, string, [string, string][]][] = [
  [
    "packages/core/src/index.ts",
    "packages/core/src/core.test.ts",
    [
      ["a.order - b.order", "b.order - a.order"],
      ["seen.has(item.id)", "true"],
      ["id === targetId", "id !== targetId"],
      ['placement === "after"', 'placement === "before"'],
      ["next! - 1", "next! + 1"],
      ["previous + 1", "previous - 1"],
      ["(next - previous) / 2", "(next - previous) * 2"],
      ["seen.has(parent)", "true"],
      ["if (!next || next.kind !== item.kind)", "if (false)"],
    ],
  ],
  [
    "packages/crypto/src/index.ts",
    "packages/crypto/src/crypto.test.ts",
    [
      ["kdf.memory !== 65536", "false"],
      ["kdf.iterations !== 3", "false"],
      ["kdf.parallelism !== 1", "false"],
      ["decode(kdf.salt).length !== 16", "false"],
      ["password.length < 12", "password.length < 11"],
      ["envelope.v !== 1", "false"],
      ["decode(envelope.iv).length !== 12", "false"],
      ["e.updatedAt,", "0,"],
      ["e.deleted,", "false,"],
      ["item.keyVersion === 1", "true"],
      ["bytes.length > 5 * 1024 * 1024", "bytes.length >= 5 * 1024 * 1024"],
      ["expected.some((n, i) => n !== actual[i])", "false"],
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
    "packages/sync/src/sync.test.ts",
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
      ["event.cursor <= cursor", "false"],
      ["event.cursor > page.cursor", "false"],
      ['navigator.locks.request("veylo-sync", run)', "run()"],
    ],
  ],
  [
    "packages/api-client/src/index.ts",
    "packages/api-client/src/api-client.test.ts",
    [
      ['credentials: "same-origin"', 'credentials: "omit"'],
      ['cache: "no-store"', 'cache: "default"'],
      ["if (!response.ok)", "if (false)"],
      [
        "pullSchema.parse(await request(`/sync?cursor=${cursor}`))",
        "await request(`/sync?cursor=${cursor}`)",
      ],
      ['eventSchema.parse(await request("/sync", mutation))', 'await request("/sync", mutation)'],
    ],
  ],
  [
    "apps/api/src/index.ts",
    "apps/api/src/api.test.ts",
    [
      ['c.req.header("Origin") !== c.env.APP_ORIGIN', "false"],
      ['c.req.header("X-Veylo-Request") !== "1"', "false"],
      [
        'Date.now() - c.get("session").reauthAt > REAUTH_LIFETIME',
        'Date.now() - c.get("session").reauthAt >= REAUTH_LIFETIME',
      ],
      ['row.device.status === "revoked"', "false"],
      ["current.bundleVersion !== baseVersion", "false"],
      ["bundle.id === userId", "true"],
      ["n.id === v.id", "true"],
      ["n.previous.length >= v.previous.length", "true"],
      ['ch.sessionId !== c.get("session").id', "false"],
      ["credential.userId !== ch.userId", "false"],
      ["if (!result.verified)", "if (false)"],
      ["if (!updated)", "if (false)"],
      ['if (!device || device.status === "revoked")', "if (!device)"],
      ["asset.id !== id", "false"],
      ['onlyIf: { etagDoesNotMatch: "*" }', "onlyIf: {}"],
    ],
  ],
  [
    "packages/db/src/accounts.ts",
    "packages/db/src/db.test.ts",
    [
      ["gt(challenges.expiresAt, Date.now())", "gt(challenges.expiresAt, Date.now() - 1)"],
      ["eq(challenges.purpose, purpose)", "eq(challenges.id, hash)"],
      ["gt(sessions.expiresAt, Date.now())", "gt(sessions.expiresAt, Date.now() - 1)"],
      ["eq(passkeys.counter, old)", "eq(passkeys.id, id)"],
      ["eq(users.bundleVersion, baseVersion)", "eq(users.id, userId)"],
      ["eq(devices.userId, userId)", "eq(devices.id, devices.id)"],
      ['status !== "revoked"', "true"],
      ['status === "pending"', "true"],
      ["eq(devices.status, current.status)", "eq(devices.id, id)"],
      ['if (action === "revoke")', "if (false)"],
    ],
  ],
  [
    "packages/db/src/index.ts",
    "packages/db/src/db.test.ts",
    [
      ["mutation.baseVersion + 1", "mutation.baseVersion + 2"],
      ["eq(schema.items.version, mutation.baseVersion)", "sql`1 = 1`"],
      ["eq(schema.items.userId, userId)", "sql`1 = 1`"],
      ["sizes.length > count", "sizes.length >= count"],
      ["cursor > (latest?.cursor ?? 0)", "false"],
      ["JSON.stringify(event.item) !== JSON.stringify(mutation.item)", "false"],
    ],
  ],
  [
    "apps/web/src/application/vault.client.ts",
    "tests/vault.test.ts",
    [
      ["await currentWrites.catch(() => {});", "await currentWrites;"],
      ["page && !crdt.pageDeleted(page)", "page"],
      ["if (version < localVersion)", "if (false)"],
      ["if (asset.id !== id)", "if (false)"],
      ['if (choice === "remote") return', "if (true) return"],
    ],
  ],
  [
    "apps/web/src/application/backup.client.ts",
    "tests/vault.test.ts",
    [
      ["if (!(await db.items.get(item.id)))", "if (true)"],
      ["(?:veylo-file:|#file=)", "veylo-file:"],
    ],
  ],
  [
    "apps/web/src/application/vault.client.ts",
    "apps/web/src/application/vault-auth.test.ts",
    [
      [
        "remote.bundle = keyBundleSchema.parse(remote.bundle)",
        "keyBundleSchema.parse(remote.bundle)",
      ],
      ["bound !== session.userId", "false"],
      ["bundle.id !== session.userId", "false"],
      ["if (!session.approved) return", "if (false) return"],
    ],
  ],
  [
    "apps/web/src/application/notion-import.client.ts",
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
    file === "apps/web/src/application/vault.client.ts" &&
    from === "if (!session.approved) return"
  )
    return "connect stores session.approved in state before calling syncNow, which independently refuses to sync an unapproved device.";
  if (file === "packages/db/src/index.ts" && from === "eq(schema.items.userId, userId)")
    return "For reachable repository states, an item's userId is its vault's owner. The CAS still matches vaultId and its authorized subquery requires that vault's owner to equal userId. No API transfers vault ownership; corrupt internal rows are outside this equivalence.";
};
type TestReport = {
  success: boolean;
  numFailedTests: number;
  numTotalTests: number;
  numRuntimeErrorTestSuites?: number;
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
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    child.kill("SIGTERM");
  }, 60_000);
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  clearTimeout(timer);
  await writeFile(resolve(directory, `${name}.log`), stdout + stderr);
  if (timedOut) return "timeout";
  let data: TestReport;
  try {
    data = JSON.parse(await readFile(report, "utf8")) as TestReport;
  } catch {
    return "error";
  }
  if (code === 0 && data.success && data.numTotalTests > 0) return "survived";
  return data.numFailedTests > 0 && !data.numRuntimeErrorTestSuites ? "killed" : "error";
}
for (const [file, , changes] of groups) {
  const source = await readFile(file, "utf8");
  for (const [from] of changes)
    if (!source.includes(from)) throw new Error(`Mutation target not found in ${file}: ${from}`);
}
if (process.argv.includes("--check")) {
  const count = groups.reduce((total, [, , changes]) => total + changes.length, 0);
  console.log(`Validated ${count} mutation targets`);
  process.exit(0);
}
await mkdir(directory, { recursive: true });
if ((await run(undefined, "baseline")) !== "survived")
  throw new Error("Baseline tests must pass before mutation testing");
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
    if (!original.includes(from)) throw new Error(`Mutation target not found in ${file}: ${from}`);
    await writeFile(resolve(directory, "original.ts"), original);
    active = { file, original, mutated: original.replace(from, to) };
    try {
      writeFileSync(file, active.mutated);
      const outcome = await run(test, `mutant-${results.length + 1}`);
      const equivalence = outcome === "survived" ? equivalentReason(file, from) : undefined;
      const status = equivalence ? "equivalent" : outcome;
      results.push({ file, from, to, status, equivalence });
      console.log(`${results.length}: ${status} ${file}: ${from} -> ${to}`);
    } finally {
      restore();
    }
    await writeFile(resolve(directory, "summary.json"), JSON.stringify(results, null, 2));
  }
if ((await run(undefined, "restored")) !== "survived")
  throw new Error("Restored source must pass the full suite");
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
  ),
);
if (counts.survived || counts.error || counts.timeout) process.exitCode = 1;

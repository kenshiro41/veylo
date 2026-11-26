import { readFileSync, writeFileSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path"; // Targeted semantic mutations, not an exhaustive Stryker score. No production changes survive a run.
import { z } from "zod";
import { equivalentReason, groups } from "./mutation-targets";
const testReportSchema = z.object({
  success: z.boolean(),
  numFailedTests: z.number(),
  numTotalTests: z.number(),
  numRuntimeErrorTestSuites: z.number().optional(),
});
const directory = resolve("mutation-results");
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

import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import * as v from "valibot";
import { resolveTargets } from "./check";

const mteMutantSchema = v.object({
  id: v.string(),
  mutatorName: v.string(),
  replacement: v.string(),
  status: v.string(),
  killedBy: v.optional(v.array(v.string()), () => []),
  coveredBy: v.optional(v.array(v.string()), () => []),
  statusReason: v.optional(v.string()),
});

const reportFilesSchema = v.record(
  v.string(),
  v.object({
    mutants: v.array(mteMutantSchema),
  }),
  );
const mteReportSchema = v.object({
  files: v.pipe(
    v.custom<v.InferInput<typeof reportFilesSchema>>(
      (input) => input !== null && typeof input === "object" && !Array.isArray(input),
    ),
    reportFilesSchema,
  ),
});

const root = resolve(import.meta.dir, "../..");
const reportFile = resolve(root, ".mutator/report/mutation.json");
const { resolved, accepted } = await resolveTargets(root);
const onlyArgs = resolved.flatMap((entry) => ["--only", entry.mutant.key]);
const extraArgs = process.argv.slice(2);

const startedAt = performance.now();
const child = Bun.spawn(
  [
    process.execPath,
    "scripts/run.ts",
    "mutator",
    ...onlyArgs,
    "--concurrency",
    "4",
    "--reporter",
    "text",
    "--reporter",
    "json",
    "--report-dir",
    ".mutator/report",
    ...extraArgs,
  ],
  {
    cwd: root,
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
  },
);
const exitCode = await child.exited;
const elapsedSeconds = ((performance.now() - startedAt) / 1000).toFixed(1);
if (exitCode !== 0 && exitCode !== 2) {
  throw new Error(`mutator exited with unexpected code ${exitCode}`);
}

const report = v.parse(mteReportSchema, JSON.parse(await readFile(reportFile, "utf8")));
const byKey = new Map<string, { file: string; mutant: v.InferOutput<typeof mteMutantSchema> }>();
for (const [file, data] of Object.entries(report.files)) {
  for (const mutant of data.mutants) byKey.set(mutant.id, { file, mutant });
}

const failures: string[] = [];
const counts = { Killed: 0, Ignored: 0, Other: 0 };

for (const { spec, mutant } of resolved) {
  const actual = byKey.get(mutant.key);
  if (!actual) {
    failures.push(`#${spec.id} ${spec.file} (${mutant.key}): missing from mutation report`);
    counts.Other++;
    continue;
  }
  const { status, statusReason } = actual.mutant;
  if (spec.equivalentReason) {
    const expectedReason = accepted[mutant.key]?.reason;
    if (status === "Ignored" && statusReason?.includes(expectedReason ?? "")) {
      counts.Ignored++;
    } else if (status === "Killed") {
      counts.Killed++;
    } else {
      failures.push(
        `#${spec.id} ${spec.file} (${mutant.key}): expected Ignored (accepted), got ${status} (${statusReason ?? "no reason"})`,
      );
      counts.Other++;
    }
    continue;
  }
  if (status === "Killed") {
    counts.Killed++;
  } else {
    failures.push(
      `#${spec.id} ${spec.file} (${mutant.key}): expected Killed, got ${status} (${statusReason ?? "no reason"})`,
    );
    counts.Other++;
  }
}

await Bun.write(
  Bun.stdout,
  `Target verification summary (${elapsedSeconds}s): total=${resolved.length}, killed=${counts.Killed}, accepted=${counts.Ignored}, failed=${failures.length}\n`,
);

if (failures.length > 0) {
  for (const line of failures) console.error(`FAIL: ${line}`);
  process.exitCode = 1;
}

import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { z } from "zod";
import { resolveTargets } from "./check";

const mteMutantSchema = z.object({
  id: z.string(),
  mutatorName: z.string(),
  replacement: z.string(),
  status: z.string(),
  killedBy: z.array(z.string()).default([]),
  coveredBy: z.array(z.string()).default([]),
  statusReason: z.string().optional(),
});

const mteReportSchema = z.object({
  files: z.record(
    z.string(),
    z.object({
      mutants: z.array(mteMutantSchema),
    }),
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

const report = mteReportSchema.parse(JSON.parse(await readFile(reportFile, "utf8")));
const byKey = new Map<string, { file: string; mutant: z.infer<typeof mteMutantSchema> }>();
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

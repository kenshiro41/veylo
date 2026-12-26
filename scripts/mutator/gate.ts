import { existsSync, readFileSync } from "node:fs";
import { readFile, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, matchesGlob, resolve } from "node:path";
import { loadConfig, loadPlugins, type MutatorConfig, type MutatorPlugin } from "@mizchi/mutator";
import * as v from "valibot";
import defaultPlugin from "./plugin";
import { type CriticalTarget, criticalTargets } from "./targets";

interface CoreMutant {
  key: string;
  file: string;
  mutator: string;
  range: { start: number; end: number };
  original: string;
  replacement: string;
  ignored?: string;
}

interface CoreModule {
  instrument(
    file: string,
    source: string,
    options: {
      identity: string;
      mutators?: MutatorPlugin["mutators"];
      ignorers?: MutatorPlugin["ignorers"];
      enabledMutators?: readonly string[];
      excludedMutators?: readonly string[];
    },
  ): { mutants: CoreMutant[] };
  relativePath(root: string, file: string): string;
}

export interface AcceptedEntry {
  reason: string;
  where?: string;
}

export interface ResolvedTarget {
  index: number;
  spec: CriticalTarget;
  mutant: CoreMutant;
}

const DEFAULT_EXCLUDE = ["**/node_modules/**", "**/*.d.ts", "**/*.{test,spec}.*", "**/__tests__/**"];

const acceptedEntriesSchema = v.record(
  v.string(),
  v.object({
    reason: v.pipe(v.string(), v.minLength(1)),
    where: v.optional(v.pipe(v.string(), v.minLength(1))),
  }),
);
const acceptedSchema = v.pipe(
  v.custom<v.InferInput<typeof acceptedEntriesSchema>>(
    (input) => input !== null && typeof input === "object" && !Array.isArray(input),
  ),
  acceptedEntriesSchema,
);

const reportMutantSchema = v.object({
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
    mutants: v.array(reportMutantSchema),
  }),
);
export const mutationReportSchema = v.object({
  files: v.pipe(
    v.custom<v.InferInput<typeof reportFilesSchema>>(
      (input) => input !== null && typeof input === "object" && !Array.isArray(input),
    ),
    reportFilesSchema,
  ),
});
export type MutationReport = v.InferOutput<typeof mutationReportSchema>;

function loadCore(): CoreModule {
  const requireHere = createRequire(import.meta.url);
  const mutatorDir = dirname(requireHere.resolve("@mizchi/mutator/package.json"));
  const requireMutator = createRequire(resolve(mutatorDir, "package.json"));
  return requireMutator(requireMutator.resolve("@mizchi/mutator-core")) as CoreModule;
}

function locateUniqueSnippet(source: string, file: string, snippet: string) {
  const start = source.indexOf(snippet);
  if (start < 0) throw new Error(`Mutation target not found in ${file}: ${snippet}`);
  if (start !== source.lastIndexOf(snippet))
    throw new Error(`Mutation target is ambiguous in ${file}: ${snippet}`);
  return { start, end: start + snippet.length };
}

function overlapsTarget(mutant: CoreMutant, span: { start: number; end: number }, enclosing?: boolean) {
  if (enclosing) return mutant.range.start <= span.start && mutant.range.end >= span.end;
  return mutant.range.start >= span.start && mutant.range.end <= span.end;
}

function isIncludedByConfig(file: string, config: MutatorConfig): boolean {
  const normalized = file.replaceAll("\\", "/");
  const includes = config.include ?? ["src/**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}"];
  const excludes = [...DEFAULT_EXCLUDE, ...(config.exclude ?? [])];
  return (
    includes.some((pattern) => matchesGlob(normalized, pattern)) &&
    !excludes.some((pattern) => matchesGlob(normalized, pattern))
  );
}

function parseWhereFile(where: string | undefined): string | undefined {
  if (!where) return undefined;
  return /^(.+?):\d+:\d+(?: |$)/.exec(where)?.[1]?.replaceAll("\\", "/");
}

async function loadInstrumentation(root: string): Promise<{
  config: MutatorConfig | undefined;
  mutators: MutatorPlugin["mutators"];
  ignorers: MutatorPlugin["ignorers"];
}> {
  const loaded = await loadConfig(root);
  if (!loaded) {
    return {
      config: undefined,
      mutators: defaultPlugin.mutators ?? [],
      ignorers: defaultPlugin.ignorers ?? [],
    };
  }
  const plugins = await loadPlugins(root, loaded.config.plugins ?? []);
  return {
    config: loaded.config,
    mutators: plugins.mutators,
    ignorers: plugins.ignorers,
  };
}

function instrumentFile(
  core: CoreModule,
  root: string,
  relFile: string,
  options: {
    mutators: MutatorPlugin["mutators"];
    ignorers: MutatorPlugin["ignorers"];
    config: MutatorConfig | undefined;
  },
) {
  const absFile = resolve(root, relFile);
  const source = readFileSync(absFile, "utf8");
  const result = core.instrument(absFile, source, {
    identity: core.relativePath(root, absFile),
    mutators: options.mutators,
    ...(options.ignorers?.length ? { ignorers: options.ignorers } : {}),
    ...(options.config?.enabledMutators?.length
      ? { enabledMutators: options.config.enabledMutators }
      : {}),
    ...(options.config?.excludedMutators?.length
      ? { excludedMutators: options.config.excludedMutators }
      : {}),
  });
  return { source, mutants: result.mutants };
}

/** Validates critical target specs against mutator config, AST instrumentation, and accepted equivalents. */
export async function resolveCriticalTargets(
  root = process.cwd(),
  targets: readonly CriticalTarget[] = criticalTargets,
): Promise<{
  resolved: ResolvedTarget[];
  accepted: Record<string, AcceptedEntry>;
  config: MutatorConfig | undefined;
}> {
  const core = loadCore();
  const { config, mutators, ignorers } = await loadInstrumentation(root);
  const instrumented = new Map<string, { source: string; mutants: CoreMutant[] }>();
  const resolved: ResolvedTarget[] = [];

  for (let i = 0; i < targets.length; i++) {
    const spec = targets[i];
    if (config && !isIncludedByConfig(spec.file, config)) {
      throw new Error(`Target #${i + 1} (${spec.file}) is excluded by mutator.config.ts`);
    }
    let entry = instrumented.get(spec.file);
    if (!entry) {
      entry = instrumentFile(core, root, spec.file, { mutators, ignorers, config });
      instrumented.set(spec.file, entry);
    }
    const span = locateUniqueSnippet(entry.source, spec.file, spec.snippet);
    const matches = entry.mutants.filter(
      (mutant) =>
        !mutant.ignored &&
        (!spec.mutator || mutant.mutator === spec.mutator) &&
        mutant.original === spec.original &&
        mutant.replacement === spec.replacement &&
        overlapsTarget(mutant, span, spec.enclosing),
    );
    if (matches.length !== 1) {
      throw new Error(
        `Target #${i + 1} in ${spec.file} matched ${matches.length} mutants for "${spec.snippet}" (${spec.original} -> ${spec.replacement})`,
      );
    }
    resolved.push({ index: i + 1, spec, mutant: matches[0] });
  }

  const acceptedPath = resolve(root, "mutator.accepted.json");
  const accepted: Record<string, AcceptedEntry> = existsSync(acceptedPath)
    ? v.parse(acceptedSchema, JSON.parse(readFileSync(acceptedPath, "utf8")))
    : {};
  const byKey = new Map(resolved.map((entry) => [entry.mutant.key, entry]));

  for (const [key, entry] of Object.entries(accepted)) {
    const whereFile = parseWhereFile(entry.where);
    const target = byKey.get(key);
    if (target) {
      if (whereFile && whereFile !== target.spec.file) {
        throw new Error(
          `mutator.accepted.json where path mismatch for ${key}: expected ${target.spec.file}, got ${whereFile}`,
        );
      }
      continue;
    }
    if (!whereFile || (config && !isIncludedByConfig(whereFile, config)) || !existsSync(resolve(root, whereFile))) {
      throw new Error(`mutator.accepted.json contains stale or unexpected key ${key}`);
    }
    const fileEntry =
      instrumented.get(whereFile) ??
      instrumentFile(core, root, whereFile, { mutators, ignorers, config });
    instrumented.set(whereFile, fileEntry);
    if (!fileEntry.mutants.some((mutant) => !mutant.ignored && mutant.key === key)) {
      throw new Error(`mutator.accepted.json contains stale or unexpected key ${key}`);
    }
  }

  return { resolved, accepted, config };
}

/**
 * Enforces the strict critical verdict contract: only `Killed` or explicitly justified
 * `Ignored` (`mutator.accepted.json`) passes; Timeout, RuntimeError, CompileError,
 * NoCoverage, Pending, Survived, or missing entries fail.
 */
export function evaluateTargetReport(params: {
  resolved: readonly ResolvedTarget[];
  accepted: Readonly<Record<string, AcceptedEntry>>;
  report: MutationReport;
}): {
  total: number;
  killed: number;
  accepted: number;
  failures: string[];
  warnings: string[];
} {
  const { resolved, accepted, report } = params;
  const byKey = new Map<string, v.InferOutput<typeof reportMutantSchema>>();
  for (const data of Object.values(report.files)) {
    for (const mutant of data.mutants) byKey.set(mutant.id, mutant);
  }

  const failures: string[] = [];
  const warnings: string[] = [];
  let killed = 0;
  let acceptedCount = 0;

  for (const { index, spec, mutant } of resolved) {
    const actual = byKey.get(mutant.key);
    if (!actual) {
      failures.push(`#${index} ${spec.file} (${mutant.key}): missing from mutation report`);
      continue;
    }
    const { status, statusReason } = actual;
    const expectedAccepted = accepted[mutant.key];
    if (expectedAccepted) {
      if (status === "Ignored" && statusReason?.includes(`accepted: ${expectedAccepted.reason}`)) {
        acceptedCount++;
      } else if (status === "Killed") {
        killed++;
        warnings.push(`accepted entry ${mutant.key} (${spec.file}) is now Killed and can be removed`);
      } else {
        failures.push(
          `#${index} ${spec.file} (${mutant.key}): expected Ignored (accepted) or Killed, got ${status} (${statusReason ?? "no reason"})`,
        );
      }
      continue;
    }
    if (status === "Killed") {
      killed++;
    } else {
      failures.push(
        `#${index} ${spec.file} (${mutant.key}): expected Killed, got ${status} (${statusReason ?? "no reason"})`,
      );
    }
  }

  return { total: resolved.length, killed, accepted: acceptedCount, failures, warnings };
}

function resolveReportDir(extraArgs: readonly string[], configuredDir: string): string {
  let reportDir = configuredDir;
  for (let i = 0; i < extraArgs.length; i++) {
    const arg = extraArgs[i];
    if (arg === "--report-dir" && extraArgs[i + 1]) {
      reportDir = extraArgs[i + 1];
      i++;
    } else if (arg.startsWith("--report-dir=")) {
      reportDir = arg.slice("--report-dir=".length);
    }
  }
  return reportDir;
}

export function selectMutationShard<T>(targets: readonly T[], shard = "1/1"): T[] {
  if (!["1/1", "1/2", "2/2", "1/4", "2/4", "3/4", "4/4"].includes(shard)) {
    throw new Error("Invalid mutation shard: " + shard);
  }
  const [index, total] = shard.split("/").map(Number);
  if (index > total || total > targets.length) throw new Error("Invalid mutation shard: " + shard);
  return targets.filter((_, position) => position % total === index - 1);
}

export function mutationTargetArgs(resolved: readonly ResolvedTarget[], scoped: boolean): string[] {
  const only = resolved.flatMap((entry) => ["--only", entry.mutant.key]);
  if (!scoped) return only;
  const files = [...new Set(resolved.map((entry) => entry.spec.file))].sort();
  return [...files.flatMap((file) => ["--include", file]), ...only];
}

async function runTargets(root: string, extraArgs: readonly string[]) {
  const { resolved: allTargets, accepted, config } = await resolveCriticalTargets(root);
  const resolved = selectMutationShard(allTargets, process.env.VEYLO_MUTATION_SHARD);
  const reportDir = resolve(root, resolveReportDir(extraArgs, config?.reportDir ?? ".mutator/report"));
  const reportFile = resolve(reportDir, "mutation.json");
  await rm(reportFile, { force: true });

  const targetArgs = mutationTargetArgs(resolved, process.env.VEYLO_MUTATION_SCOPED === "true");
  const startedAt = performance.now();
  const child = Bun.spawn([process.execPath, "run", "test:mutation", ...targetArgs, ...extraArgs], {
    cwd: root,
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
  });
  const exitCode = await child.exited;
  const elapsedSeconds = ((performance.now() - startedAt) / 1000).toFixed(1);
  if (exitCode !== 0 && exitCode !== 2) {
    throw new Error(`mutator exited with unexpected code ${exitCode}`);
  }
  if (!existsSync(reportFile)) {
    throw new Error(`mutation report was not written to ${reportFile}`);
  }

  const report = v.parse(mutationReportSchema, JSON.parse(await readFile(reportFile, "utf8")));
  const evaluation = evaluateTargetReport({ resolved, accepted, report });
  await Bun.write(
    Bun.stdout,
    `Target verification summary (${elapsedSeconds}s): total=${evaluation.total}, killed=${evaluation.killed}, accepted=${evaluation.accepted}, failed=${evaluation.failures.length}\n`,
  );
  for (const warning of evaluation.warnings) console.warn(`WARN: ${warning}`);
  if (evaluation.failures.length > 0) {
    for (const line of evaluation.failures) console.error(`FAIL: ${line}`);
    process.exitCode = 1;
  }
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const runIndex = args.indexOf("--run");
  if (runIndex >= 0) {
    const extraArgs = [...args.slice(0, runIndex), ...args.slice(runIndex + 1)];
    await runTargets(process.cwd(), extraArgs);
  } else {
    const { resolved, accepted } = await resolveCriticalTargets();
    await Bun.write(
      Bun.stdout,
      `Validated ${resolved.length} critical mutation targets (${Object.keys(accepted).length} accepted)\n`,
    );
  }
}

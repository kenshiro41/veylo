import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import type { MutatorPlugin } from "@mizchi/mutator";
import * as v from "valibot";
import plugin from "./plugin";
import { type MutationTargetSpec, mutationTargets } from "./targets";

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
    options: { identity: string; mutators: MutatorPlugin["mutators"] },
  ): { mutants: CoreMutant[] };
  relativePath(root: string, file: string): string;
}

export interface ResolvedTarget {
  spec: MutationTargetSpec;
  mutant: CoreMutant;
}

const acceptedEntriesSchema = v.record(
  v.string(),
  v.object({ reason: v.pipe(v.string(), v.minLength(1)) }),
);
const acceptedSchema = v.pipe(
  v.custom<v.InferInput<typeof acceptedEntriesSchema>>(
    (input) => input !== null && typeof input === "object" && !Array.isArray(input),
  ),
  acceptedEntriesSchema,
);

function loadCore(): CoreModule {
  const requireHere = createRequire(import.meta.url);
  const mutatorDir = dirname(requireHere.resolve("@mizchi/mutator/package.json"));
  const requireMutator = createRequire(resolve(mutatorDir, "package.json"));
  const coreEntry = requireMutator.resolve("@mizchi/mutator-core");
  return requireMutator(coreEntry) as CoreModule;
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

export async function resolveTargets(root = process.cwd()): Promise<{
  resolved: ResolvedTarget[];
  accepted: Record<string, { reason: string }>;
}> {
  const core = loadCore();
  const mutators = (plugin as MutatorPlugin).mutators ?? [];
  const instrumented = new Map<string, { source: string; mutants: CoreMutant[] }>();
  const resolved: ResolvedTarget[] = [];
  for (const spec of mutationTargets) {
    let entry = instrumented.get(spec.file);
    if (!entry) {
      const absFile = resolve(root, spec.file);
      const source = readFileSync(absFile, "utf8");
      const result = core.instrument(absFile, source, {
        identity: core.relativePath(root, absFile),
        mutators,
      });
      entry = { source, mutants: result.mutants };
      instrumented.set(spec.file, entry);
    }
    const span = locateUniqueSnippet(entry.source, spec.file, spec.legacyFrom);
    const matches = entry.mutants.filter(
      (mutant) =>
        !mutant.ignored &&
        (!spec.match.mutator || mutant.mutator === spec.match.mutator) &&
        mutant.original === spec.match.original &&
        mutant.replacement === spec.match.replacement &&
        overlapsTarget(mutant, span, spec.match.enclosing),
    );
    if (matches.length !== 1) {
      throw new Error(
        `Target #${spec.id} in ${spec.file} matched ${matches.length} mutants for "${spec.legacyFrom}" (${spec.match.original} -> ${spec.match.replacement})`,
      );
    }
    resolved.push({ spec, mutant: matches[0] });
  }

  const acceptedPath = resolve(root, "mutator.accepted.json");
  const accepted: Record<string, { reason: string }> = existsSync(acceptedPath)
    ? v.parse(acceptedSchema, JSON.parse(readFileSync(acceptedPath, "utf8")))
    : {};
  const expectedAccepted = new Map<string, string>();
  for (const { spec, mutant } of resolved) {
    if (spec.equivalentReason) expectedAccepted.set(mutant.key, spec.equivalentReason);
  }
  if (!process.argv.includes("--print-accepted")) {
    for (const [key, reason] of expectedAccepted) {
      if (accepted[key]?.reason !== reason) {
        throw new Error(`mutator.accepted.json missing or mismatched reason for ${key}`);
      }
    }
    for (const key of Object.keys(accepted)) {
      if (!expectedAccepted.has(key)) {
        throw new Error(`mutator.accepted.json contains stale or unexpected key ${key}`);
      }
    }
  }
  return { resolved, accepted };
}

if (import.meta.main) {
  const { resolved } = await resolveTargets();
  if (process.argv.includes("--print-accepted")) {
    const out = Object.fromEntries(
      resolved
        .filter((r) => r.spec.equivalentReason)
        .map((r) => [r.mutant.key, { reason: r.spec.equivalentReason }]),
    );
    await Bun.write(Bun.stdout, `${JSON.stringify(out, null, 2)}\n`);
  } else {
    await Bun.write(Bun.stdout, `Validated ${resolved.length} mutation targets\n`);
  }
}

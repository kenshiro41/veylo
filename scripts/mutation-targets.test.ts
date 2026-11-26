import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { applyMutant, BUILTIN_MUTATOR_NAMES, instrument } from "@mizchi/mutator-core";
import semanticMutator from "./mutator-plugin";
import { groups } from "./mutation-targets";

const files = new Map<string, [string, string][]>();
for (const [file, , changes] of groups) {
  files.set(file, [...(files.get(file) ?? []), ...changes]);
}

for (const [file, changes] of files) {
  test(`Mutator generates every existing semantic edit in ${file}`, () => {
    const source = readFileSync(file, "utf8");
    const { mutants } = instrument(file, source, {
      arid: false,
      weak: false,
      excludedMutators: BUILTIN_MUTATOR_NAMES,
      mutators: [semanticMutator],
    });
    const active = mutants.filter((mutant) => !mutant.ignored);
    for (const [from, to] of changes) {
      const expected = source.replace(from, to);
      expect(active.filter((mutant) => applyMutant(source, mutant) === expected)).toHaveLength(1);
    }
    expect(active).toHaveLength(changes.length);
  });
}

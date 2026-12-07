import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import {
  evaluateTargetReport,
  mutationTargetArgs,
  resolveCriticalTargets,
  selectMutationShard,
  type ResolvedTarget,
} from "./gate";

const gateScript = resolve(import.meta.dir, "gate.ts");
const repoRoot = resolve(import.meta.dir, "../..");

test("all 104 critical mutation targets and accepted equivalents match mutator.config.ts", async () => {
  const result = Bun.spawnSync([process.execPath, gateScript], {
    cwd: repoRoot,
    stdout: "pipe",
    stderr: "pipe",
  });
  expect({ code: result.exitCode, error: result.stderr.toString() }).toEqual({
    code: 0,
    error: "",
  });
  expect(result.stdout.toString()).toBe(
    "Validated 104 critical mutation targets (3 accepted)\n",
  );
});

test.each([
  ["not found", "export const x = a.order - b.order;\n", "if (seen.has(item.id)) continue;"],
  [
    "ambiguous",
    "export const x = a.order - b.order;\nexport const y = a.order - b.order;\n",
    "a.order - b.order",
  ],
])("a target that is %s fails preflight without writing results", async (reason, source, target) => {
  const root = await mkdtemp(resolve(tmpdir(), "veylo-mutator-gate-"));
  const file = resolve(root, "packages/core/src/index.ts");
  try {
    await mkdir(resolve(root, "packages/core/src"), { recursive: true });
    await Bun.write(file, source);
    const result = Bun.spawnSync([process.execPath, gateScript], {
      cwd: root,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(result.exitCode).toBe(1);
    expect(result.stderr.toString()).toContain(`in packages/core/src/index.ts: ${target}`);
    expect(result.stderr.toString()).toContain(reason);
    expect(await Bun.file(file).text()).toBe(source);
    expect(existsSync(resolve(root, ".mutator"))).toBe(false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("preflight rejects stale keys and empty reasons in mutator.accepted.json", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "veylo-mutator-accepted-"));
  const file = resolve(root, "packages/core/src/index.ts");
  try {
    await mkdir(resolve(root, "packages/core/src"), { recursive: true });
    await Bun.write(file, "export const compare = (a: { order: number }, b: { order: number }) => a.order - b.order;\n");
    const target = [
      {
        file: "packages/core/src/index.ts",
        snippet: "a.order - b.order",
        mutator: "ArithmeticOperator",
        original: "a.order - b.order",
        replacement: "a.order + b.order",
      },
    ];
    await Bun.write(
      resolve(root, "mutator.accepted.json"),
      JSON.stringify({ nonexistentKey: { reason: "stale" } }),
    );
    await expect(resolveCriticalTargets(root, target)).rejects.toThrow("stale or unexpected key");

    await Bun.write(
      resolve(root, "mutator.accepted.json"),
      JSON.stringify({ nonexistentKey: { reason: "" } }),
    );
    await expect(resolveCriticalTargets(root, target)).rejects.toThrow();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

describe("evaluateTargetReport", () => {
  const sampleTarget: ResolvedTarget = {
    index: 1,
    spec: {
      file: "packages/core/src/index.ts",
      snippet: "a.order - b.order",
      mutator: "ArithmeticOperator",
      original: "a.order - b.order",
      replacement: "a.order + b.order",
    },
    mutant: {
      key: "k1",
      file: "/repo/packages/core/src/index.ts",
      mutator: "ArithmeticOperator",
      range: { start: 0, end: 15 },
      original: "a.order - b.order",
      replacement: "a.order + b.order",
    },
  };

  test("scopes instrumentation to unique target files without dropping mutation keys", () => {
    const secondTarget: ResolvedTarget = {
      ...sampleTarget,
      index: 2,
      mutant: { ...sampleTarget.mutant, key: "k2" },
    };
    const thirdTarget: ResolvedTarget = {
      ...sampleTarget,
      index: 3,
      spec: { ...sampleTarget.spec, file: "apps/api/src/auth/auth-session.ts" },
      mutant: { ...sampleTarget.mutant, file: "/repo/apps/api/src/auth/auth-session.ts", key: "k3" },
    };
    const targets = [sampleTarget, secondTarget, thirdTarget];
    expect(mutationTargetArgs(targets, false)).toEqual(["--only", "k1", "--only", "k2", "--only", "k3"]);
    expect(mutationTargetArgs(targets, true)).toEqual([
      "--include",
      "apps/api/src/auth/auth-session.ts",
      "--include",
      "packages/core/src/index.ts",
      "--only",
      "k1",
      "--only",
      "k2",
      "--only",
      "k3",
    ]);
  });

  test("accepts Killed and validly accepted Ignored targets", () => {
    const secondTarget: ResolvedTarget = {
      ...sampleTarget,
      index: 2,
      mutant: { ...sampleTarget.mutant, key: "k2" },
    };
    const evaluation = evaluateTargetReport({
      resolved: [sampleTarget, secondTarget],
      accepted: { k2: { reason: "proved equivalent" } },
      report: {
        files: {
          "packages/core/src/index.ts": {
            mutants: [
              {
                id: "k1",
                mutatorName: "ArithmeticOperator",
                replacement: "a.order + b.order",
                status: "Killed",
                killedBy: ["core.test.ts#order"],
                coveredBy: ["core.test.ts#order"],
              },
              {
                id: "k2",
                mutatorName: "ArithmeticOperator",
                replacement: "a.order + b.order",
                status: "Ignored",
                statusReason: "accepted: proved equivalent",
                killedBy: [],
                coveredBy: [],
              },
            ],
          },
        },
      },
    });
    expect(evaluation).toEqual({
      total: 2,
      killed: 1,
      accepted: 1,
      failures: [],
      warnings: [],
    });
  });

  test.each([
    "Survived",
    "Timeout",
    "RuntimeError",
    "CompileError",
    "NoCoverage",
    "Pending",
    "Ignored",
  ])("rejects non-accepted target with status %s", (status) => {
    const evaluation = evaluateTargetReport({
      resolved: [sampleTarget],
      accepted: {},
      report: {
        files: {
          "packages/core/src/index.ts": {
            mutants: [
              {
                id: "k1",
                mutatorName: "ArithmeticOperator",
                replacement: "a.order + b.order",
                status,
                killedBy: [],
                coveredBy: [],
              },
            ],
          },
        },
      },
    });
    expect(evaluation.failures).toHaveLength(1);
    expect(evaluation.failures[0]).toContain(`expected Killed, got ${status}`);
  });

  test("rejects missing targets and accepted targets without matching reason", () => {
    const missing = evaluateTargetReport({
      resolved: [sampleTarget],
      accepted: {},
      report: { files: {} },
    });
    expect(missing.failures[0]).toContain("missing from mutation report");

    const mismatchedAccepted = evaluateTargetReport({
      resolved: [sampleTarget],
      accepted: { k1: { reason: "expected reason" } },
      report: {
        files: {
          "packages/core/src/index.ts": {
            mutants: [
              {
                id: "k1",
                mutatorName: "ArithmeticOperator",
                replacement: "a.order + b.order",
                status: "Ignored",
                statusReason: "accepted: different reason",
                killedBy: [],
                coveredBy: [],
              },
            ],
          },
        },
      },
    });
    expect(mismatchedAccepted.failures[0]).toContain("expected Ignored (accepted) or Killed");
  });
});

test.each([1, 2, 4])("mutation shard partition %i covers all targets exactly once", (total) => {
  const targets = Array.from({ length: 104 }, (_, index) => index);
  const parts = Array.from({ length: total }, (_, index) =>
    selectMutationShard(targets, `${index + 1}/${total}`),
  );
  expect(parts.flat().toSorted((a, b) => a - b)).toEqual(targets);
  expect(Math.max(...parts.map((part) => part.length))).toBeLessThanOrEqual(
    Math.ceil(targets.length / total),
  );
});

test.each(["0/2", "3/2", "1/3", "1/0", "1/5", "", "1/4 "])(
  "rejects invalid mutation shard %s",
  (shard) => {
    expect(() => selectMutationShard([1, 2, 3, 4], shard)).toThrow();
  },
);

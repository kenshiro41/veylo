import { describe, expect, test } from "bun:test";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import type { MutatorPlugin } from "@mizchi/mutator";
import customPlugin from "./plugin";

interface CoreMutant {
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
      enabledMutators?: readonly string[];
    },
  ): { mutants: CoreMutant[] };
}

function loadCore(): CoreModule {
  const requireHere = createRequire(import.meta.url);
  const mutatorDir = dirname(requireHere.resolve("@mizchi/mutator/package.json"));
  const requireMutator = createRequire(resolve(mutatorDir, "package.json"));
  return requireMutator(requireMutator.resolve("@mizchi/mutator-core")) as CoreModule;
}

const core = loadCore();
const customMutators = customPlugin.mutators ?? [];

function mutate(source: string, mutatorName: string): CoreMutant[] {
  const { mutants } = core.instrument("/repo/src/sample.ts", source, {
    identity: "src/sample.ts",
    mutators: customMutators,
    enabledMutators: [mutatorName],
  });
  return mutants.filter((mutant) => !mutant.ignored && mutant.mutator === mutatorName);
}

function applyMutants(source: string, mutants: CoreMutant[]): string[] {
  return mutants.map(
    (mutant) =>
      source.slice(0, mutant.range.start) + mutant.replacement + source.slice(mutant.range.end),
  );
}

describe("NumericBoundary", () => {
  test("mutates positive integer upper bounds, literal multiplications, baseVersion + 1, and v.maxLength", () => {
    const greater = "export const over = (n: number) => n > 10;";
    expect(applyMutants(greater, mutate(greater, "NumericBoundary"))).toEqual([
      "export const over = (n: number) => n > 11;",
    ]);

    const multiplied = "export const tooBig = (size: number) => size > 64 * 1024;";
    expect(applyMutants(multiplied, mutate(multiplied, "NumericBoundary"))).toEqual([
      "export const tooBig = (size: number) => size > 64 * 1024 + 1;",
    ]);

    const version = "export const next = (item: { baseVersion: number }) => item.baseVersion + 1;";
    expect(applyMutants(version, mutate(version, "NumericBoundary"))).toEqual([
      "export const next = (item: { baseVersion: number }) => item.baseVersion + 2;",
    ]);

    const schema = "export const s = v.pipe(v.string(), v.maxLength(32));";
    expect(applyMutants(schema, mutate(schema, "NumericBoundary"))).toEqual([
      "export const s = v.pipe(v.string(), v.maxLength(33));",
    ]);
  });

  test("ignores non-positive, non-integer, non-literal, and unrelated expressions", () => {
    const source = [
      "export const a = (n: number) => n > 0;",
      "export const b = (n: number) => n > 1.5;",
      "export const c = (n: number) => n >= 10;",
      "export const d = (n: number, k: number) => n > k * 1024;",
      "export const e = (item: { version: number; baseVersion: number }) => item.version + 1 + (item.baseVersion + 2);",
      "export const f = v.maxLength(0);",
      "export const g = other.maxLength(32);",
    ].join("\n");
    expect(mutate(source, "NumericBoundary")).toEqual([]);
  });
});

describe("ValibotContracts", () => {
  test("relaxes numeric v.literal, v.pipe(b64, v.length), v.safeInteger, and v.parse(*Schema)", () => {
    const lit = "export const version = v.literal(2);";
    expect(applyMutants(lit, mutate(lit, "ValibotContracts"))).toEqual([
      "export const version = v.pipe(v.number(), v.finite());",
    ]);

    const b64 = "export const token = v.pipe(b64, v.length(43));";
    expect(applyMutants(b64, mutate(b64, "ValibotContracts"))).toEqual([
      "export const token = b64;",
    ]);

    const safeInt = "export const count = v.pipe(v.number(), v.safeInteger(), v.minValue(0));";
    expect(applyMutants(safeInt, mutate(safeInt, "ValibotContracts"))).toEqual([
      "export const count = v.pipe(v.number(), v.minValue(0));",
    ]);

    const parse = "export const parsed = v.parse(recordSchema, rawInput);";
    expect(applyMutants(parse, mutate(parse, "ValibotContracts"))).toEqual([
      "export const parsed = rawInput;",
    ]);
  });

  test("ignores non-numeric literals, non-Schema parse calls, and unrelated calls", () => {
    const source = [
      'export const kind = v.literal("notes");',
      "export const otherPipe = v.pipe(v.string(), v.minLength(1));",
      "export const parsed = v.parse(validator, rawInput);",
      "export const custom = other.parse(recordSchema, rawInput);",
    ].join("\n");
    expect(mutate(source, "ValibotContracts")).toEqual([]);
  });
});

describe("DrizzlePredicates", () => {
  test("skews gt(..., Date.now()) and drops eq(...) or liveSession inside and(...)", () => {
    const expiry = "export const q = gt(sessions.expiresAt, Date.now());";
    expect(applyMutants(expiry, mutate(expiry, "DrizzlePredicates"))).toEqual([
      "export const q = gt(sessions.expiresAt, Date.now() - 1);",
    ]);

    const filter = "export const w = and(eq(t.userId, uid), liveSession, otherCondition);";
    expect(applyMutants(filter, mutate(filter, "DrizzlePredicates"))).toEqual([
      "export const w = and(undefined, liveSession, otherCondition);",
      "export const w = and(eq(t.userId, uid), undefined, otherCondition);",
    ]);
  });

  test("ignores single-arg and(...) and non-Date.now() gt(...)", () => {
    const source = [
      "export const q = gt(sessions.expiresAt, now);",
      "export const single = and(eq(t.userId, uid));",
      "export const nonEq = and(lt(t.a, 1), ne(t.b, 2));",
    ].join("\n");
    expect(mutate(source, "DrizzlePredicates")).toEqual([]);
  });
});

describe("SqlTemplatePredicates", () => {
  test("mutates CAS version check and scope predicate inside sql tagged templates", () => {
    const source =
      "export const stmt = sql`select 1 where coalesce(previous.version, 0) = ${expected} and previous.user_id = v.user_id and previous.vault_id = v.id`;";
    expect(applyMutants(source, mutate(source, "SqlTemplatePredicates"))).toEqual([
      "export const stmt = sql`select 1 where 1 = 1 and previous.user_id = v.user_id and previous.vault_id = v.id`;",
      "export const stmt = sql`select 1 where coalesce(previous.version, 0) = ${expected} and 1 = 1`;",
    ]);
  });

  test("ignores non-sql tagged templates and unmatched sql templates", () => {
    const source = [
      "export const a = raw`where coalesce(previous.version, 0) = ${expected} and previous.user_id = v.user_id and previous.vault_id = v.id`;",
      "export const b = sql`select * from pages where id = ${id}`;",
    ].join("\n");
    expect(mutate(source, "SqlTemplatePredicates")).toEqual([]);
  });
});

describe("AwaitAndPromiseControl", () => {
  test("drops awaited call statements in catch blocks and removes empty .catch(() => {}) handlers", () => {
    const catchBlock = [
      "export async function run() {",
      "  try { await work(); } catch { await rollback(); record(); }",
      "}",
    ].join("\n");
    expect(applyMutants(catchBlock, mutate(catchBlock, "AwaitAndPromiseControl"))).toEqual([
      ["export async function run() {", "  try { await work(); } catch { ; record(); }", "}"].join(
        "\n",
      ),
    ]);

    const swallowed = "export const p = fetchData().catch(() => {});";
    expect(applyMutants(swallowed, mutate(swallowed, "AwaitAndPromiseControl"))).toEqual([
      "export const p = fetchData();",
    ]);
  });

  test("ignores non-empty catch handlers and non-call await expressions", () => {
    const source = [
      "export const handled = fetchData().catch((err) => { report(err); });",
      "export const expr = fetchData().catch(() => null);",
      "export async function f(promise: Promise<void>) { try { await promise; } catch { await promise; } }",
    ].join("\n");
    expect(mutate(source, "AwaitAndPromiseControl")).toEqual([]);
  });
});

describe("FallbackDrop", () => {
  test("replaces nullish coalescing with primitive literal fallbacks", () => {
    const source = [
      "export const a = x ?? 0;",
      "export const b = x ?? false;",
      'export const c = x ?? "fallback";',
      "export const d = x ?? null;",
    ].join("\n");
    const mutants = mutate(source, "FallbackDrop");
    expect(mutants.map((mutant) => mutant.replacement)).toEqual(["0", "false", '"fallback"', "null"]);
  });

  test("ignores non-literal fallbacks and logical OR operators", () => {
    const source = [
      "export const a = x ?? defaultVal;",
      "export const b = x || 0;",
      "export const c = x ?? {};",
    ].join("\n");
    expect(mutate(source, "FallbackDrop")).toEqual([]);
  });
});

describe("DexieAndLocksContracts", () => {
  test("replaces scoped Dexie delete with clear() and bypasses locks.request serialization", () => {
    const dexie = 'export const del = (id: string) => db.items.where("vaultId").equals(id).delete();';
    expect(applyMutants(dexie, mutate(dexie, "DexieAndLocksContracts"))).toEqual([
      "export const del = (id: string) => db.items.clear();",
    ]);

    const lock = 'export const runLocked = () => locks.request("sync", run);';
    expect(applyMutants(lock, mutate(lock, "DexieAndLocksContracts"))).toEqual([
      "export const runLocked = () => run();",
    ]);
  });

  test("ignores incomplete Dexie chains and non-2-arg or non-locks request calls", () => {
    const source = [
      'export const a = db.items.where("vaultId").delete();',
      'export const b = locks.request("sync", { mode: "exclusive" }, run);',
      'export const c = other.request("sync", run);',
    ].join("\n");
    expect(mutate(source, "DexieAndLocksContracts")).toEqual([]);
  });
});

describe("SecurityAndRegex", () => {
  test("mutates AAD fields inside JSON.stringify arrays, !pageDeleted guards, and non-capturing regex alternations", () => {
    const aad = "export const s = JSON.stringify([page.id, page.updatedAt, page.deleted]);";
    expect(applyMutants(aad, mutate(aad, "SecurityAndRegex"))).toEqual([
      "export const s = JSON.stringify([page.id, 0, page.deleted]);",
      "export const s = JSON.stringify([page.id, page.updatedAt, false]);",
    ]);

    const guard = "export const allow = (ready: boolean, pageDeleted: boolean) => ready && !pageDeleted;";
    expect(applyMutants(guard, mutate(guard, "SecurityAndRegex"))).toEqual([
      "export const allow = (ready: boolean, pageDeleted: boolean) => ready && true;",
    ]);

    const regex = "export const re = /^(?:foo|bar)$/u;";
    expect(applyMutants(regex, mutate(regex, "SecurityAndRegex"))).toEqual([
      "export const re = /^foo$/u;",
    ]);
  });

  test("ignores arrays outside JSON.stringify, left-hand guards, and capturing groups", () => {
    const source = [
      "export const arr = [page.updatedAt, page.deleted];",
      "export const left = !pageDeleted && ready;",
      "export const orGuard = ready || !pageDeleted;",
      "export const otherGuard = ready && !otherFlag;",
      "export const capturing = /^(foo|bar)$/u;",
    ].join("\n");
    expect(mutate(source, "SecurityAndRegex")).toEqual([]);
  });
});

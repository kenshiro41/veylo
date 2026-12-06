import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  attemptErrors,
  releaseSelectionErrors,
  selectionFlags,
  verificationErrors,
} from "./native-verification.ts";

function job(selected: boolean) {
  return { result: selected ? "success" : "skipped" };
}

function candidate(runtime = false) {
  const outputs = Object.fromEntries(selectionFlags.map((key) => [key, String(runtime)]));
  return {
    prepare: { result: "success", outputs },
    static: job(true),
    cloudflare: job(runtime),
    vitest: job(runtime),
    e2e: job(runtime),
    a11y: job(runtime),
    preview: job(runtime),
    storybook: job(runtime),
    mutation: job(runtime),
    performance: job(runtime),
  };
}

await test("accepts docs-only and full native selections", () => {
  assert.deepEqual(verificationErrors(candidate(), false), []);
  assert.deepEqual(verificationErrors(candidate(true), false), []);
});

await test("rejects failed, cancelled, skipped, or missing selected jobs", () => {
  for (const result of ["failure", "cancelled", "skipped"]) {
    const needs = { ...candidate(true), e2e: { result } };
    assert.notEqual(verificationErrors(needs, false).length, 0);
  }
  const { e2e: _e2e, ...missing } = candidate(true);
  assert.notEqual(verificationErrors(missing, false).length, 0);
});

await test("rejects invalid selection, unexpected execution, and cancellation", () => {
  const needs = candidate();
  delete needs.prepare.outputs.e2e;
  assert.notEqual(verificationErrors(needs, false).length, 0);
  const unexpected = { ...candidate(), e2e: { result: "success" } };
  assert.notEqual(verificationErrors(unexpected, false).length, 0);
  assert.notEqual(verificationErrors(candidate(true), true).length, 0);
  assert.notEqual(verificationErrors(null, false).length, 0);
  assert.notEqual(verificationErrors([], false).length, 0);
  assert.notEqual(verificationErrors({ prepare: { outputs: [] } }, false).length, 0);
});

await test("normal PRs can reuse successful jobs from an earlier attempt", () => {
  assert.deepEqual(attemptErrors("1", "2", false), []);
  assert.deepEqual(attemptErrors("2", "2", false), []);
  assert.notEqual(attemptErrors("2", "1", false).length, 0);
  for (const invalid of ["", "0", "-1", "1.5", "01", "9007199254740992"]) {
    assert.notEqual(attemptErrors(invalid, "2", false).length, 0);
    assert.notEqual(attemptErrors("1", invalid, false).length, 0);
  }
});

await test("release candidates still require a fresh complete attempt", () => {
  assert.deepEqual(attemptErrors("2", "2", true), []);
  assert.notEqual(attemptErrors("1", "2", true).length, 0);
});

await test("release selection requires every flag and explicit profile", () => {
  const full = candidate(true);
  const outputs = { ...full.prepare.outputs, release: "true" };
  const needs = { ...full, prepare: { result: "success", outputs } };
  assert.deepEqual(releaseSelectionErrors(needs), []);
  assert.notEqual(releaseSelectionErrors(full).length, 0);
  for (const flag of selectionFlags) {
    const incomplete = { ...outputs, [flag]: "false" };
    const changed = { ...needs, prepare: { result: "success", outputs: incomplete } };
    assert.notEqual(releaseSelectionErrors(changed).length, 0);
  }
});

await test("the detector emits exactly the canonical full selection", () => {
  const detector = fileURLToPath(new URL("./check-paths.sh", import.meta.url));
  const output = execFileSync("bash", [detector, "", "", "all"], { encoding: "utf8" });
  const expected = selectionFlags.map((flag) => flag + "=true").toSorted();
  assert.deepEqual(output.trim().split("\n").toSorted(), expected);
});

import assert from "node:assert/strict";
import { test } from "node:test";
import { selectionFlags, verificationErrors } from "./native-verification.ts";

function job(selected: boolean) {
  return { result: selected ? "success" : "skipped" };
}

function candidate(runtime = false) {
  const outputs = Object.fromEntries(selectionFlags.map((key) => [key, String(runtime)]));
  return {
    prepare: { result: "success", outputs },
    static: job(true),
    "ci-tools": job(runtime),
    cloudflare: job(runtime),
    vitest: job(runtime),
    e2e: job(runtime),
    a11y: job(runtime),
    preview: job(runtime),
    storybook: job(runtime),
    mutation: job(runtime),
    performance: job(runtime),
    "code-analysis": job(runtime),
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

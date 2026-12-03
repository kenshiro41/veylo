import assert from "node:assert/strict";
import { test } from "node:test";
import { selectionFlags, verificationErrors } from "./native-verification.ts";

function job(selected: boolean) {
  return { result: selected ? "success" : "skipped" };
}

function candidate(runtime = false, pilot = false) {
  const outputs = Object.fromEntries(selectionFlags.map((key) => [key, String(runtime)]));
  return {
    prepare: { result: "success", outputs },
    static: job(true),
    "ci-tools": job(runtime),
    cloudflare: job(runtime),
    vitest: job(runtime),
    e2e: job(runtime && pilot),
    a11y: job(runtime && pilot),
    preview: job(runtime && pilot),
    storybook: job(runtime && pilot),
    mutation: job(runtime && pilot),
    performance: job(runtime && pilot),
    "code-analysis": job(runtime && pilot),
  };
}

await test("accepts docs-only and full native selections", () => {
  assert.deepEqual(verificationErrors(candidate(), true, false), []);
  assert.deepEqual(verificationErrors(candidate(true, true), true, false), []);
  assert.deepEqual(verificationErrors(candidate(true), false, false), []);
});

await test("rejects failed, cancelled, skipped, or missing selected jobs", () => {
  for (const result of ["failure", "cancelled", "skipped"]) {
    const needs = { ...candidate(true, true), e2e: { result } };
    assert.notEqual(verificationErrors(needs, true, false).length, 0);
  }
  const { e2e: _e2e, ...missing } = candidate(true, true);
  assert.notEqual(verificationErrors(missing, true, false).length, 0);
});

await test("rejects invalid selection, unexpected execution, and cancellation", () => {
  const needs = candidate();
  delete needs.prepare.outputs.e2e;
  assert.notEqual(verificationErrors(needs, true, false).length, 0);
  const unexpected = { ...candidate(), e2e: { result: "success" } };
  assert.notEqual(verificationErrors(unexpected, true, false).length, 0);
  assert.notEqual(verificationErrors(candidate(true, true), true, true).length, 0);
  assert.notEqual(verificationErrors(null, true, false).length, 0);
  assert.notEqual(verificationErrors([], true, false).length, 0);
  assert.notEqual(verificationErrors({ prepare: { outputs: [] } }, true, false).length, 0);
});

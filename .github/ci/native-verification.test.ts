import assert from "node:assert/strict";
import test from "node:test";
import { verificationErrors } from "./native-verification.ts";

function candidate(runtime = false, pilot = false) {
  const outputs = Object.fromEntries(
    "static workflows dependencies runtime deploy performance browser coverage e2e a11y visual pwa preview storybook mutation perf code_analysis"
      .split(" ")
      .map((key) => [key, String(runtime)]),
  );
  const job = (selected: boolean) => ({ result: selected ? "success" as const : "skipped" as const });
  return {
    prepare: { result: "success" as const, outputs },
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

test("accepts docs-only, native pilot, and legacy selections", () => {
  assert.deepEqual(verificationErrors(candidate(), true, false), []);
  assert.deepEqual(verificationErrors(candidate(true, true), true, false), []);
  assert.deepEqual(verificationErrors(candidate(true), false, false), []);
});

test("rejects failed, cancelled, skipped, or missing selected jobs", () => {
  for (const result of ["failure", "cancelled", "skipped"] as const) {
    assert.notEqual(
      verificationErrors({ ...candidate(true, true), e2e: { result } }, true, false).length,
      0,
    );
  }
  const { e2e: _e2e, ...missing } = candidate(true, true);
  assert.notEqual(verificationErrors(missing, true, false).length, 0);
});

test("rejects invalid selection, unexpected execution, and cancellation", () => {
  const needs = candidate();
  delete needs.prepare.outputs.e2e;
  assert.notEqual(verificationErrors(needs, true, false).length, 0);
  assert.notEqual(
    verificationErrors({ ...candidate(), e2e: { result: "success" } }, true, false).length,
    0,
  );
  assert.notEqual(verificationErrors(candidate(true, true), true, true).length, 0);
});

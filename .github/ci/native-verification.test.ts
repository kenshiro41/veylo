import assert from "node:assert/strict";
import test from "node:test";
import { verificationErrors } from "./native-verification.ts";

function candidate(runtime = false) {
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
    e2e: job(runtime),
    a11y: job(runtime),
    preview: job(runtime),
    storybook: job(runtime),
    mutation: job(runtime),
    performance: job(runtime),
    "code-analysis": job(runtime),
  };
}

test("accepts docs-only and full native selections", () => {
  assert.deepEqual(verificationErrors(candidate(), false), []);
  assert.deepEqual(verificationErrors(candidate(true), false), []);
});

test("rejects failed, cancelled, skipped, or missing selected jobs", () => {
  for (const result of ["failure", "cancelled", "skipped"] as const) {
    assert.notEqual(verificationErrors({ ...candidate(true), e2e: { result } }, false).length, 0);
  }
  const { e2e: _e2e, ...missing } = candidate(true);
  assert.notEqual(verificationErrors(missing, false).length, 0);
});

test("rejects invalid selection, unexpected execution, and cancellation", () => {
  const needs = candidate();
  delete needs.prepare.outputs.e2e;
  assert.notEqual(verificationErrors(needs, false).length, 0);
  assert.notEqual(
    verificationErrors({ ...candidate(), e2e: { result: "success" } }, false).length,
    0,
  );
  assert.notEqual(verificationErrors(candidate(true), true).length, 0);
});

import { isRecord } from "./record.ts";
import selection from "./selection-flags.json" with { type: "json" };

function record(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

export const selectionFlags = [...selection.base, ...selection.suites];

function validAttempt(value: string): boolean {
  return /^[1-9]\d*$/.test(value) && Number.isSafeInteger(Number(value));
}

export function attemptErrors(prepare: string, current: string, release: boolean): string[] {
  if (!validAttempt(prepare) || !validAttempt(current) || Number(prepare) > Number(current)) {
    return ["Invalid verification attempt"];
  }
  if (release && prepare !== current) return ["Release verification requires a full rerun"];
  return [];
}

export function verificationErrors(input: unknown, cancelled: boolean): string[] {
  if (cancelled) return ["Workflow cancelled"];
  const needs = record(input);
  const outputs = record(record(needs.prepare).outputs);
  const invalid = selectionFlags.filter(
    (flag) => outputs[flag] !== "true" && outputs[flag] !== "false",
  );
  if (invalid.length) return [`Missing or invalid selection: ${invalid.join(", ")}`];
  const selected = (...keys: string[]) => keys.some((key) => outputs[key] === "true");
  const expected = {
    prepare: true,
    static: true,
    cloudflare: selected("runtime"),
    vitest: selected("runtime") || selected("coverage"),
    e2e: selected("e2e"),
    a11y: selected("a11y"),
    preview: selected("visual", "pwa", "preview"),
    storybook: selected("storybook"),
    mutation: selected("mutation"),
    performance: selected("perf"),
  };
  const errors: string[] = [];
  for (const [name, required] of Object.entries(expected)) {
    const result = record(needs[name]).result;
    if (result !== (required ? "success" : "skipped")) {
      errors.push(`${name}: unexpected result (required: ${required})`);
    }
  }
  return errors;
}

export function releaseSelectionErrors(input: unknown): string[] {
  const outputs = record(record(record(input).prepare).outputs);
  if (outputs.release !== "true") return ["Release profile missing"];
  const missing = selectionFlags.filter((flag) => outputs[flag] !== "true");
  return missing.length ? [`Missing release selection: ${missing.join(", ")}`] : [];
}

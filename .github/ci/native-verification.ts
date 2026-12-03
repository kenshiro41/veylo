function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function record(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

const baseFlags = [
  "static",
  "workflows",
  "dependencies",
  "runtime",
  "deploy",
  "performance",
  "browser",
];
const suiteFlags = [
  "coverage",
  "e2e",
  "a11y",
  "visual",
  "pwa",
  "preview",
  "storybook",
  "mutation",
  "perf",
  "code_analysis",
];

export const selectionFlags = [...baseFlags, ...suiteFlags];

export function verificationErrors(input: unknown, pilot: boolean, cancelled: boolean): string[] {
  if (cancelled) return ["Workflow cancelled"];
  const needs = record(input);
  const outputs = record(record(needs.prepare).outputs);
  const invalid = selectionFlags.filter(
    (flag) => outputs[flag] !== "true" && outputs[flag] !== "false",
  );
  if (invalid.length) return [`Missing or invalid selection: ${invalid.join(", ")}`];
  const selected = (...keys: string[]) => keys.some((key) => outputs[key] === "true");
  const suites = (...keys: string[]) => pilot && selected(...keys);
  const expected = {
    prepare: true,
    static: true,
    "ci-tools": selected(...baseFlags.filter((key) => key !== "static")),
    cloudflare: selected("runtime"),
    vitest: selected("runtime") || suites("coverage"),
    e2e: suites("e2e"),
    a11y: suites("a11y"),
    preview: suites("visual", "pwa", "preview"),
    storybook: suites("storybook"),
    mutation: suites("mutation"),
    performance: suites("perf"),
    "code-analysis": suites("code_analysis"),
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

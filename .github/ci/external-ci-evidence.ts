import { ProviderSchemaError, trace } from "./external-ci-api.ts";
import type { ProviderRun, Verification } from "./external-ci-api.ts";

// Decode only trusted schema fields; never include raw values in diagnostics.
export function responseField<T>(
  provider: ProviderRun["provider"],
  operation: string,
  field: string,
  decode: () => T,
): T {
  try {
    return decode();
  } catch {
    trace("response-schema", { provider, operation, field, classification: "schema-mismatch" });
    throw new ProviderSchemaError();
  }
}

export function safeState(value: unknown, allowed: readonly string[]): string {
  if (value === undefined || value === null || value === "") return "missing";
  if (typeof value !== "string") return "invalid-type";
  return allowed.includes(value.toLowerCase()) ? value.toLowerCase() : "unknown";
}

export function check(
  run: ProviderRun,
  field: string,
  valid: boolean,
  { expected, observed }: { expected: string | number; observed?: string | number },
): boolean {
  if (!valid)
    trace("evidence-mismatch", {
      run,
      field,
      expected,
      observed,
      classification: "evidence-mismatch",
    });
  return valid;
}

// Missing metadata can be an eventually consistent read, but any populated
// conflicting identity is a failure. Never accept missing evidence as success.
export function identity(
  run: ProviderRun,
  field: string,
  actual: unknown,
  expected: string,
): Verification {
  if (actual === expected) return "success";
  const missing = actual === undefined || actual === null || actual === "";
  trace("identity-check", {
    provider: run.provider,
    run,
    field,
    expected,
    actual:
      typeof actual === "string" &&
      (/^[0-9a-f-]{36,40}$/i.test(actual) ||
        actual === "external-pr.yml" ||
        actual === "external-release.yml")
        ? actual
        : undefined,
    classification: missing ? "metadata-pending" : "identity-mismatch",
  });
  return missing ? "pending" : "failure";
}

export function evidence(results: Verification[]): Verification {
  return results.includes("failure")
    ? "failure"
    : results.includes("pending")
      ? "pending"
      : "success";
}
export function missing(value: unknown): boolean {
  return value === null || value === undefined;
}

export function workflowNames(run: Extract<ProviderRun, { provider: "circleci" }>): string[] {
  return [
    ...(run.mask.includes("b") ? ["external-browser"] : []),
    ...(run.mask.includes("s") ? ["external-storybook"] : []),
  ];
}

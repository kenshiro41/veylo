import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { array, object } from "./external-ci-api.ts";
import type { JsonObject, Profile } from "./external-ci-api.ts";

class ControllerInputError extends Error {
  constructor(code: "Invalid PR number" | "Unexpected workflow" | "PR input mismatch") {
    super(code);
    this.name = "ControllerInputError";
  }
}

export function prNumber(value: unknown): number {
  if (typeof value !== "string" || !/^[1-9]\d*$/.test(value))
    throw new ControllerInputError("Invalid PR number");
  const number = Number(value);
  if (!Number.isSafeInteger(number) || String(number) !== value)
    throw new ControllerInputError("Invalid PR number");
  return number;
}

export function nativeProfile(run: JsonObject): Profile {
  if (run.event !== "pull_request") throw new ControllerInputError("Unexpected workflow");
  if (run.path === ".github/workflows/pr-tests.yml") return "external";
  if (run.path === ".github/workflows/release-candidate.yml") return "release";
  throw new ControllerInputError("Unexpected workflow");
}

export function lifecycleEvent(payload: JsonObject): void {
  const run = object(payload.workflow_run);
  if (
    run.path !== ".github/workflows/external-ci-lifecycle.yml" ||
    run.event !== "pull_request_target" ||
    run.conclusion !== "success"
  )
    throw new ControllerInputError("Unexpected workflow");
}

export function nativeCandidates(payload: JsonObject): string[] {
  const run = object(payload.workflow_run);
  nativeProfile(run);
  return array(run.pull_requests).map((value) => {
    const number = object(value).number;
    if (typeof number !== "number") throw new ControllerInputError("Invalid PR number");
    return String(prNumber(String(number)));
  });
}

function weeklyArgument(value: unknown): string {
  if (typeof value !== "string" || value.length !== 40 || !/^[0-9a-f]{40}$/.test(value))
    throw new ControllerInputError("PR input mismatch");
  return "weekly:" + value;
}

export function manualCandidate(payload: JsonObject, argument: string): void {
  const inputs = object(payload.inputs ?? {});
  const weekly = inputs.weekly_sha ?? "";
  if (weekly !== "") {
    if ((inputs.pr ?? "") !== "" || argument !== weeklyArgument(weekly))
      throw new ControllerInputError("PR input mismatch");
    return;
  }
  if (prNumber(inputs.pr) !== prNumber(argument))
    throw new ControllerInputError("PR input mismatch");
}

export function inputDiagnostic(error: unknown): string {
  return error instanceof ControllerInputError ? error.message : "Controller operation failed";
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const payload: unknown = JSON.parse(readFileSync(process.argv[2], "utf8"));
    console.log(JSON.stringify(nativeCandidates(object(payload))));
  } catch (error) {
    console.error("::error::External CI routing: " + inputDiagnostic(error));
    process.exitCode = 1;
  }
}

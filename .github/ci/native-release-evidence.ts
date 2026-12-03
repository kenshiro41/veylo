import { isRecord } from "./record.ts";

function record(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) throw new Error("Invalid GitHub response object");
  return value;
}

function array(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new Error("Invalid GitHub response array");
  return value;
}

function sha(value: unknown): string {
  if (typeof value !== "string" || !/^[0-9a-f]{40}$/.test(value)) {
    throw new Error("Invalid candidate SHA");
  }
  return value;
}

function positiveInteger(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    throw new Error("Invalid GitHub identifier");
  }
  return value;
}

export type Candidate = {
  number: number;
  head: string;
  base: string;
  merge: string;
};

export type Run = {
  id: number;
  sequence: number;
  attempt: number;
  title: unknown;
  status: unknown;
  conclusion: unknown;
};

export function readCandidate(input: unknown, number: number, repository: string): Candidate {
  const pull = record(input);
  const base = record(pull.base);
  const head = record(pull.head);
  if (
    pull.number !== number ||
    pull.state !== "open" ||
    base.ref !== "main" ||
    record(base.repo).full_name !== repository ||
    record(head.repo).full_name !== repository ||
    !array(pull.labels).some((label) => record(label).name === "release-candidate")
  ) {
    throw new Error("Current PR is not an eligible release candidate");
  }
  return { number, head: sha(head.sha), base: sha(base.sha), merge: sha(pull.merge_commit_sha) };
}

export function sameCandidate(left: Candidate, right: Candidate): boolean {
  return (
    left.number === right.number &&
    left.head === right.head &&
    left.base === right.base &&
    left.merge === right.merge
  );
}

function matchesCandidate(run: Record<string, unknown>, candidate: Candidate): boolean {
  if (run.event !== "pull_request" || run.head_sha !== candidate.head) return false;
  if (
    run.display_title === "Ignored label event [" + candidate.merge + "]" ||
    run.display_title === "Ignored metadata event [" + candidate.merge + "]"
  ) {
    return false;
  }
  const pulls = array(run.pull_requests);
  if (pulls.length !== 1) return false;
  const pull = record(pulls[0]);
  return (
    pull.number === candidate.number &&
    record(pull.head).sha === candidate.head &&
    record(pull.base).sha === candidate.base
  );
}

function readRun(run: Record<string, unknown>): Run {
  return {
    id: positiveInteger(run.id),
    sequence: positiveInteger(run.run_number),
    attempt: positiveInteger(run.run_attempt),
    title: run.display_title,
    status: run.status,
    conclusion: run.conclusion,
  };
}

export function latestRun(pages: unknown, candidate: Candidate): Run {
  const matches = array(pages)
    .flatMap((page) => array(record(page).workflow_runs).map(record))
    .filter((run) => matchesCandidate(run, candidate))
    .map(readRun);
  const run = matches.toSorted((a, b) => b.sequence - a.sequence || b.attempt - a.attempt).at(0);
  if (
    !run ||
    run.title !== "PR tests [" + candidate.merge + "]" ||
    run.status !== "completed" ||
    run.conclusion !== "success"
  ) {
    throw new Error("Latest candidate workflow has not succeeded");
  }
  return run;
}

export function sameRun(left: Run, right: Run): boolean {
  return left.id === right.id && left.attempt === right.attempt && left.sequence === right.sequence;
}

export function requireReleaseJobs(pages: unknown): void {
  const jobs = array(pages).flatMap((page) => array(record(page).jobs).map(record));
  for (const name of ["prepare", "native-required"]) {
    const selected = jobs.filter((job) => job.name === name);
    if (selected.length !== 1 || selected[0].conclusion !== "success") {
      throw new Error("Missing successful release job: " + name);
    }
    if (name === "native-required") {
      const proof = array(selected[0].steps)
        .map(record)
        .filter((step) => step.name === "Require full release verification");
      if (proof.length !== 1 || proof[0].conclusion !== "success") {
        throw new Error("Missing explicit release verification step");
      }
    }
  }
}

import {
  array,
  context,
  integer,
  latest,
  object,
  providers,
  publish,
  requireCondition,
  sha,
  string,
  timestamp,
} from "./external-ci-api.ts";
import type { Api, Candidate, Profile, Verification } from "./external-ci-api.ts";
import { decodeStatus, nativeContext } from "./external-ci-record.ts";

const workflows = { external: "pr-tests.yml", release: "release-candidate.yml" } as const;

export type Run = {
  id: number;
  sequence: number;
  attempt: number;
  profile: Profile;
  head: string;
  title: string;
  status: string;
  conclusion: unknown;
  updatedAt: number;
  pulls: unknown[];
};

export function runInfo(input: unknown): Run {
  const run = object(input);
  const profile =
    run.path === ".github/workflows/pr-tests.yml"
      ? "external"
      : run.path === ".github/workflows/release-candidate.yml"
        ? "release"
        : undefined;
  requireCondition(profile && run.event === "pull_request", "Unexpected workflow");
  return {
    id: integer(run.id),
    sequence: integer(run.run_number),
    attempt: integer(run.run_attempt),
    profile,
    head: sha(run.head_sha),
    title: string(run.display_title),
    status: string(run.status),
    conclusion: run.conclusion,
    updatedAt: timestamp(run.updated_at),
    pulls: array(run.pull_requests),
  };
}

export function matches(run: Run, candidate: Candidate): boolean {
  if (run.pulls.length !== 1 || (run.head !== candidate.head && run.head !== candidate.merge))
    return false;
  const pull = object(run.pulls[0]);
  return (
    pull.number === candidate.number &&
    object(pull.head).sha === candidate.head &&
    object(pull.base).sha === candidate.base
  );
}

export function sameRun(a: Run, b: Run): boolean {
  return (
    a.id === b.id && a.sequence === b.sequence && a.attempt === b.attempt && a.profile === b.profile
  );
}

function title(candidate: Candidate, profile: Profile): string {
  return (
    (profile === "external" ? "PR tests" : "Release candidate checks") +
    " [" +
    candidate.merge +
    "]"
  );
}

export async function latestRun(
  api: Api,
  candidate: Candidate,
  profile: Profile,
): Promise<Run | undefined> {
  const pages = await api.pages(
    "actions/workflows/" +
      workflows[profile] +
      "/runs?event=pull_request&head_sha=" +
      candidate.head +
      "&per_page=100",
  );
  const runs = pages
    .flatMap((page) => array(object(page).workflow_runs))
    .map(runInfo)
    .filter((run) => run.profile === profile && matches(run, candidate));
  return runs.toSorted((a, b) => b.sequence - a.sequence || b.attempt - a.attempt)[0];
}

export function tracker(number: number): string {
  return "veylo/external-candidate/" + number;
}

export async function readCandidate(api: Api, number: number): Promise<Candidate | undefined> {
  const pull = object(await api.github("pulls/" + number));
  if (pull.state !== "open") return undefined;
  const head = object(pull.head);
  const base = object(pull.base);
  return {
    number,
    head: sha(head.sha),
    base: sha(base.sha),
    merge: sha(pull.merge_commit_sha),
    trusted:
      head.repo !== null &&
      object(head.repo).full_name === api.repository &&
      object(pull.user).login !== "dependabot[bot]",
    release: array(pull.labels).some((label) => object(label).name === "release-candidate"),
  };
}

// The label activates a profile; it is not part of the shared candidate identity.
export function sameCandidate(
  actual: Candidate | undefined,
  expected: Candidate,
): actual is Candidate {
  return (
    !!actual &&
    actual.number === expected.number &&
    actual.head === expected.head &&
    actual.base === expected.base &&
    actual.merge === expected.merge &&
    actual.trusted === expected.trusted
  );
}

export function profileActive(candidate: Candidate, profile: Profile): boolean {
  return profile === "external" || candidate.release;
}

export async function current(api: Api, candidate: Candidate): Promise<Candidate> {
  const actual = await readCandidate(api, candidate.number);
  requireCondition(sameCandidate(actual, candidate), "Candidate changed");
  return actual;
}

// Native evidence is attempt-specific. Provider evidence is not.
// No success is emitted for a skipped/neutral job or missing attempt record.
export async function nativeResult(
  api: Api,
  candidate: Candidate,
  run: Run,
): Promise<Verification> {
  if (run.title !== title(candidate, run.profile)) return "failure";
  if (run.status !== "completed") return "pending";
  if (run.conclusion !== "success") return "failure";
  const name = run.profile === "external" ? "unit-tests" : "release-github";
  const pages = await api.pages(
    "actions/runs/" + run.id + "/attempts/" + run.attempt + "/jobs?per_page=100",
  );
  const jobs = pages
    .flatMap((page) => array(object(page).jobs))
    .map(object)
    .filter((job) => job.name === name);
  return jobs.length === 1 && jobs[0].conclusion === "success" ? "success" : "failure";
}

export async function recordNative(
  api: Api,
  candidate: Candidate,
  run: Run,
  result: Verification,
): Promise<boolean> {
  const description = "GitHub " + run.id + "." + run.attempt + " " + result;
  const name = nativeContext(run.profile);
  const previous = await latest(api, candidate.merge, name);
  const newest = await latestRun(api, candidate, run.profile);
  if (
    !newest ||
    !sameRun(newest, run) ||
    newest.status !== run.status ||
    newest.conclusion !== run.conclusion ||
    newest.title !== run.title
  )
    return false;
  if (!profileActive(await current(api, candidate), run.profile)) return false;
  if (previous?.state !== result || previous.description !== description) {
    await publish(api, candidate.merge, name, { state: result, description: description });
  }
  return true;
}

export async function verifyGate(
  api: Api,
  candidate: Candidate,
  requireRelease: boolean,
): Promise<void> {
  requireCondition(!requireRelease || candidate.release, "Release candidate label is missing");
  const activeProfiles: Profile[] = candidate.release ? ["external", "release"] : ["external"];
  const checked: Run[] = [];
  for (const profile of activeProfiles) checked.push(await verifyProfile(api, candidate, profile));
  for (const run of checked) await verifyLatestNative(api, candidate, run);
  // Verification covers the active profile set, so a changed label requires
  // a fresh verification, not invalidation of either profile's provider evidence.
  const actual = await current(api, candidate);
  requireCondition(
    actual.release === candidate.release && (!requireRelease || actual.release),
    "Release eligibility changed during verification",
  );
  console.log(
    "Verified candidate " + candidate.merge + " (point-in-time evidence; no merge authorization)",
  );
}

async function verifyProfile(api: Api, candidate: Candidate, profile: Profile): Promise<Run> {
  const run = await latestRun(api, candidate, profile);
  requireCondition(
    run && (await nativeResult(api, candidate, run)) === "success",
    "Latest native validation not successful",
  );
  const native = await latest(api, candidate.merge, nativeContext(profile));
  requireCondition(
    native?.state === "success" &&
      native.description === "GitHub " + run.id + "." + run.attempt + " success",
    "Native status is stale or absent",
  );
  for (const provider of providers) {
    const status = await latest(api, candidate.merge, context(profile, provider));
    const record = decodeStatus(status, provider);
    requireCondition(
      status?.state === "success" && (record.kind === "recorded" || record.kind === "skipped"),
      "Provider validation not successful",
    );
  }
  return run;
}

async function verifyLatestNative(api: Api, candidate: Candidate, run: Run): Promise<void> {
  const newest = await latestRun(api, candidate, run.profile);
  requireCondition(
    newest &&
      sameRun(newest, run) &&
      newest.status === "completed" &&
      newest.conclusion === "success",
    "Native validation changed during verification",
  );
}

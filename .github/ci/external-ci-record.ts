import { decodeRun } from "./external-ci-api.ts";
import type { Profile, Provider, ProviderRun, Status } from "./external-ci-api.ts";

export const noChecks = "No applicable checks";
export const unknownDispatch = "Dispatch outcome unknown; verify provider before retry";
export const expired = "Timed out: Awaiting dispatch";
export const nativeContext = (profile: Profile) => "veylo/candidate-v1-" + profile + "-native";

export type DispatchRecord =
  | { kind: "missing" }
  | { kind: "awaiting"; deadline: number }
  | { kind: "dispatching" }
  | { kind: "recorded"; run: ProviderRun }
  | { kind: "skipped" }
  | { kind: "failed" }
  | { kind: "invalid" };

export function decodeStatus(status: Status | undefined, provider: Provider): DispatchRecord {
  if (!status) return { kind: "missing" };
  if (status.state === "failure" || status.state === "error") return { kind: "failed" };
  if (status.state === "success" && status.description === noChecks) return { kind: "skipped" };
  const run = decodeRun(status.description);
  if (run?.provider === provider) return { kind: "recorded", run };
  return status.state === "pending" ? decodePending(status.description) : { kind: "invalid" };
}

function decodePending(description: string): DispatchRecord {
  const awaiting = /^Awaiting dispatch (\d+)$/.exec(description);
  if (awaiting && Number.isSafeInteger(Number(awaiting[1])))
    return { kind: "awaiting", deadline: Number(awaiting[1]) };
  if (description === "Dispatching") return { kind: "dispatching" };
  return { kind: "invalid" };
}

export function unsafeDescription(record: DispatchRecord): string | undefined {
  if (record.kind === "dispatching") return unknownDispatch;
  if (record.kind === "invalid") return "Invalid dispatch record";
  return undefined;
}

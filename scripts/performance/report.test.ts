import { describe, expect, it } from "bun:test";
import { buildReport, firstErrorLine, type Result } from "./report";

function result(operation: string, ms: number): Result {
  return { operation, ms, client: [], http: [], worker: [] };
}

const config = {
  items: 10_000,
  history: 1_000,
  devices: 3,
  latency: 0,
  idleMs: 1_000,
  samples: 2,
  mode: "profile" as const,
  legacySocket: false,
  longIdle: false,
};

const environment = {
  revision: "abc123",
  platform: "linux",
  arch: "x64",
  bun: "1.4.5",
  chromium: "159.0.0.0",
};

describe("buildReport", () => {
  it("omits failure and completedSamples on a passing run", () => {
    const report = buildReport({
      config,
      environment,
      runs: [[result("firstStartup", 100), result("initialSync", 500)]],
      details: false,
    });

    expect("failure" in report).toBe(false);
    expect("completedSamples" in report).toBe(false);
    expect(Object.keys(report.summary)).toEqual(["firstStartup", "initialSync"]);
    expect(report.summary.initialSync.latencyMs).toEqual({
      count: 1,
      p50: 500,
      p95: 500,
      p99: 500,
    });
  });

  it("preserves verified operations from sample 1 on partial failure", () => {
    const report = buildReport({
      config,
      environment,
      runs: [
        [
          result("firstStartup", 100),
          result("unlock", 200),
          result("initialSync", 90_000),
          result("deltaSync100", 1_500),
        ],
      ],
      details: true,
      failure: {
        sample: 1,
        operation: "memoList",
        message: "locator.fill: Timeout 30000ms exceeded.",
      },
    });

    expect("completedSamples" in report && report.completedSamples).toBe(0);
    expect("failure" in report && report.failure).toEqual({
      sample: 1,
      operation: "memoList",
      message: "locator.fill: Timeout 30000ms exceeded.",
    });
    expect(Object.keys(report.summary)).toEqual([
      "firstStartup",
      "unlock",
      "initialSync",
      "deltaSync100",
    ]);
    expect(report.summary.initialSync.latencyMs.p50).toBe(90_000);
  });

  it("combines completed samples with partial operations from a failing later sample", () => {
    const report = buildReport({
      config,
      environment,
      runs: [
        [result("firstStartup", 100), result("initialSync", 10_000), result("memoList", 50)],
        [result("firstStartup", 120), result("initialSync", 12_000)],
      ],
      details: false,
      failure: {
        sample: 2,
        operation: "deltaSync100",
        message: "PERF unexpected sync event count for deltaSync100: 99",
      },
    });

    expect("completedSamples" in report && report.completedSamples).toBe(1);
    expect("failure" in report && report.failure).toEqual({
      sample: 2,
      operation: "deltaSync100",
      message: "PERF unexpected sync event count for deltaSync100: 99",
    });
    expect(report.summary.firstStartup.latencyMs.count).toBe(2);
    expect(report.summary.initialSync.latencyMs.count).toBe(2);
    expect(report.summary.memoList.latencyMs.count).toBe(1);
  });

  it("handles failure before any operation completes", () => {
    const report = buildReport({
      config,
      environment,
      runs: [[]],
      details: false,
      failure: {
        sample: 1,
        message: "PERF could not load vault keys",
      },
    });

    expect(report.summary).toEqual({});
    expect("completedSamples" in report && report.completedSamples).toBe(0);
    expect("failure" in report && report.failure).toEqual({
      sample: 1,
      message: "PERF could not load vault keys",
    });
  });
});

describe("firstErrorLine", () => {
  it("extracts the first line of multi-line errors and handles non-Error values", () => {
    expect(firstErrorLine(new Error("Timeout 30000ms exceeded.\nCall log:\n  - waiting"))).toBe(
      "Timeout 30000ms exceeded.",
    );
    expect(firstErrorLine("  plain failure\r\ndetails  ")).toBe("plain failure");
    expect(firstErrorLine(new Error(""))).toBe("Unknown error");
  });
});

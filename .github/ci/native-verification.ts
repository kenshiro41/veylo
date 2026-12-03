type Result = "success" | "failure" | "cancelled" | "skipped";
type Job = { result?: Result; outputs?: Record<string, string> };
type Jobs = Record<string, Job>;

export function verificationErrors(needs: Jobs, cancelled: boolean): string[] {
  if (cancelled) return ["Workflow cancelled"];
  const outputs = needs.prepare?.outputs ?? {};
  const baseFlags = ["static", "workflows", "dependencies", "runtime", "deploy", "performance", "browser"];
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
  const invalid = [...baseFlags, ...suiteFlags].filter(
    (flag) => !["true", "false"].includes(outputs[flag] ?? ""),
  );
  if (invalid.length) return [`Missing or invalid selection: ${invalid.join(", ")}`];
  const selected = (...keys: string[]) => keys.some((key) => outputs[key] === "true");
  const expected = {
    prepare: true,
    static: true,
    "ci-tools": selected(...baseFlags.filter((key) => key !== "static")),
    cloudflare: selected("runtime"),
    vitest: selected("runtime") || selected("coverage"),
    e2e: selected("e2e"),
    a11y: selected("a11y"),
    preview: selected("visual", "pwa", "preview"),
    storybook: selected("storybook"),
    mutation: selected("mutation"),
    performance: selected("perf"),
    "code-analysis": selected("code_analysis"),
  };
  return Object.entries(expected).flatMap(([name, required]) => {
    const result = needs[name]?.result;
    return result === (required ? "success" : "skipped")
      ? []
      : [`${name}: ${result ?? "missing"}, required: ${required}`];
  });
}

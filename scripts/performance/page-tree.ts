import { chromium } from "@playwright/test";
import react from "../../apps/web/node_modules/@vitejs/plugin-react/dist/index.js";
import { resolve } from "node:path";
import { build } from "vite";
import { cssModulesConfig } from "../../apps/web/css-modules";
import type { StepMetrics, TreeBenchRun } from "./page-tree-harness";

const root = resolve(import.meta.dir, "../..");
const webRoot = resolve(root, "apps/web");
const harnessPath = resolve(import.meta.dir, "page-tree-harness.tsx");
const webAnchor = resolve(root, "apps/web/src/application/vault.client.ts");

async function buildHarness(): Promise<{ js: string; css: string }> {
  const output = await build({
    configFile: false,
    logLevel: "silent",
    root: webRoot,
    plugins: [
      react({ compiler: true }),
      {
        name: "resolve-from-web",
        async resolveId(source, importer) {
          if (importer === harnessPath && !source.startsWith(".") && !source.startsWith("@/")) {
            return this.resolve(source, webAnchor, { skipSelf: true });
          }
        },
      },
    ],
    define: {
      "process.env.NODE_ENV": '"production"',
      "process.env": "{}",
    },
    resolve: {
      alias: [
        { find: "@", replacement: resolve(webRoot, "src") },
        { find: /^react-dom\/client$/u, replacement: "react-dom/profiling" },
      ],
    },
    css: cssModulesConfig(webRoot, true),
    build: {
      write: false,
      minify: false,
      cssCodeSplit: false,
      lib: {
        entry: harnessPath,
        formats: ["es"],
        fileName: () => "harness.js",
      },
      rolldownOptions: {
        output: {
          codeSplitting: false,
          assetFileNames: "harness.[ext]",
        },
      },
    },
  });
  const list = Array.isArray(output) ? output : [output];
  const first = list[0];
  if (!first || !("output" in first)) throw new Error("Harness build failed");
  const chunk = first.output.find((item) => item.type === "chunk");
  if (!chunk || chunk.type !== "chunk") throw new Error("Missing harness chunk");
  const cssAssets = first.output.filter(
    (item): item is Extract<typeof item, { type: "asset" }> =>
      item.type === "asset" && item.fileName.endsWith(".css"),
  );
  const css = cssAssets
    .map((asset) =>
      typeof asset.source === "string" ? asset.source : new TextDecoder().decode(asset.source),
    )
    .join("\n");
  return { js: chunk.code, css };
}

function quantiles(values: number[]) {
  if (!values.length) return { count: 0, p50: 0, p95: 0, mean: 0 };
  const sorted = values.toSorted((a, b) => a - b);
  const at = (q: number) => sorted[Math.ceil(sorted.length * q) - 1] ?? 0;
  const sum = values.reduce((acc, value) => acc + value, 0);
  return {
    count: sorted.length,
    p50: Number(at(0.5).toFixed(2)),
    p95: Number(at(0.95).toFixed(2)),
    mean: Number((sum / values.length).toFixed(2)),
  };
}

function summarizeRuns(scale: number, runs: TreeBenchRun[]) {
  const operations = runs[0]?.operations.map((entry) => entry.operation) ?? [];
  const summary: Record<string, unknown> = {};
  for (const op of operations) {
    const samples = runs
      .map((run) => run.operations.find((entry) => entry.operation === op))
      .filter((entry): entry is StepMetrics => Boolean(entry));
    const extraKeys = [...new Set(samples.flatMap((sample) => Object.keys(sample.extra ?? {})))];
    const extraSummary = Object.fromEntries(
      extraKeys.map((key) => {
        const numeric = samples
          .map((sample) => sample.extra?.[key])
          .filter((value): value is number => typeof value === "number");
        if (numeric.length === samples.length) return [key, quantiles(numeric)];
        return [key, samples.map((sample) => sample.extra?.[key])];
      }),
    );
    summary[op] = {
      ms: quantiles(samples.map((sample) => sample.ms)),
      reactCommits: quantiles(samples.map((sample) => sample.reactCommits)),
      reactActualMs: quantiles(samples.map((sample) => sample.reactActualMs)),
      longTaskCount: quantiles(samples.map((sample) => sample.longTaskCount)),
      longTaskMs: quantiles(samples.map((sample) => sample.longTaskMs)),
      domNodes: samples[samples.length - 1]?.domNodes ?? 0,
      pageLinks: samples[samples.length - 1]?.pageLinks ?? 0,
      jsHeapUsedBytes: quantiles(
        samples
          .map((sample) => sample.jsHeapUsedBytes)
          .filter((value): value is number => typeof value === "number"),
      ),
      searchIndexSize: samples[samples.length - 1]?.searchIndexSize ?? null,
      ...(extraKeys.length ? { extra: extraSummary } : {}),
    };
  }
  return { scale, samples: runs.length, summary };
}

async function run() {
  const { js, css } = await buildHarness();
  const scales = (process.env.PERF_TREE_SCALES ?? "1000,10000")
    .split(",")
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isFinite(n) && n > 0);
  const sampleCount = Math.max(1, Number(process.env.PERF_TREE_SAMPLES ?? "5"));

  const browser = await chromium.launch({
    args: ["--js-flags=--expose-gc"],
  });
  try {
    const reports = [];
    for (const scale of scales) {
      const runs: TreeBenchRun[] = [];
      for (let sample = 0; sample < sampleCount; sample++) {
        console.error(`Measuring page-tree scale=${scale} sample ${sample + 1}/${sampleCount}...`);
        const context = await browser.newContext({
          serviceWorkers: "block",
          viewport: { width: 1440, height: 900 },
        });
        const page = await context.newPage();
        page.on("pageerror", (error) => console.error("Harness pageerror:", error));
        page.on("console", (msg) => {
          if (msg.type() === "error") console.error("Harness console.error:", msg.text());
        });
        const cdp = await context.newCDPSession(page);
        await page.exposeFunction("__veyloHeapBytes", async () => {
          const { usedSize } = await cdp.send("Runtime.getHeapUsage");
          return usedSize;
        });
        await page.route("https://performance.invalid/**", (route) => {
          const url = new URL(route.request().url());
          if (url.pathname === "/harness.js") {
            return route.fulfill({ contentType: "application/javascript", body: js });
          }
          if (url.pathname === "/harness.css") {
            return route.fulfill({ contentType: "text/css", body: css });
          }
          return route.fulfill({
            contentType: "text/html",
            body: '<!doctype html><html><head><link rel="stylesheet" href="/harness.css"></head><body><script type="module" src="/harness.js"></script></body></html>',
          });
        });
        await page.goto("https://performance.invalid/");
        await page.waitForFunction(() => typeof window.runPageTreeBench === "function");
        const result = await page.evaluate((count) => {
          if (!window.runPageTreeBench) throw new Error("Missing harness");
          return window.runPageTreeBench(count);
        }, scale);
        runs.push(result);
        await context.close();
      }
      reports.push(summarizeRuns(scale, runs));
    }

    console.log(
      JSON.stringify(
        {
          revision: Bun.spawnSync(["git", "rev-parse", "HEAD"], { stderr: "ignore" })
            .stdout.toString()
            .trim(),
          platform: process.platform,
          arch: process.arch,
          bun: Bun.version,
          chromium: browser.version(),
          reports,
        },
        null,
        2,
      ),
    );
  } finally {
    await browser.close();
  }
}

await run();

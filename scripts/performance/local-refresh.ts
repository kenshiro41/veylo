import { chromium } from "@playwright/test";
import { resolve } from "node:path";
import { build } from "vite";
import type { ScaleReport } from "./local-refresh-harness";

const root = resolve(import.meta.dir, "../..");
const harnessPath = resolve(import.meta.dir, "local-refresh-harness.ts");
const webAnchor = resolve(root, "apps/web/src/application/vault.client.ts");

async function buildHarness() {
  const output = await build({
    configFile: false,
    logLevel: "silent",
    root: resolve(root, "apps/web"),
    plugins: [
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
      alias: { "@": resolve(root, "apps/web/src") },
    },
    build: {
      write: false,
      minify: false,
      lib: {
        entry: harnessPath,
        formats: ["es"],
        fileName: () => "harness.js",
      },
      rolldownOptions: {
        output: {
          codeSplitting: false,
        },
      },
    },
  });
  const list = Array.isArray(output) ? output : [output];
  const first = list[0];
  if (!first || !("output" in first)) throw new Error("Harness build failed");
  const chunk = first.output.find((item) => item.type === "chunk");
  if (!chunk || chunk.type !== "chunk") throw new Error("Missing harness chunk");
  return chunk.code;
}

async function run() {
  const bundle = await buildHarness();
  const browser = await chromium.launch({
    args: ["--js-flags=--expose-gc"],
  });
  try {
    const context = await browser.newContext({ serviceWorkers: "block" });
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
        return route.fulfill({ contentType: "application/javascript", body: bundle });
      }
      return route.fulfill({
        contentType: "text/html",
        body: '<!doctype html><html><body><script type="module" src="/harness.js"></script></body></html>',
      });
    });
    await page.goto("https://performance.invalid/");
    await page.waitForFunction(() => typeof window.runLocalRefreshBench === "function");

    const scales = (process.env.PERF_REFRESH_SCALES ?? "1000,10000")
      .split(",")
      .map((s) => Number(s.trim()))
      .filter((n) => Number.isFinite(n) && n > 0);

    const reports: ScaleReport[] = [];
    for (const count of scales) {
      console.error(`Measuring local-refresh at ${count} personal + 500 shared pages...`);
      const result = await page.evaluate(
        ([personal, shared]) => {
          if (!window.runLocalRefreshBench) throw new Error("Missing harness");
          return window.runLocalRefreshBench(personal, shared);
        },
        [count, 500] as const,
      );
      reports.push(result);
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

import { type Plugin } from "vite";

const SETUP_ID_RE = /(?:^|\/)@mizchi\/mutator-vitest\/(?:dist|src)\/setup\.[jt]s$/u;

const BROWSER_SETUP_CODE = `
import { afterAll, afterEach, beforeEach, inject } from "vite-plus/test";

const config = inject("mutator");
const GLOBAL = "__mutator__";
const ns = {
  active: config.active,
  collect: config.active === null,
  modules: [],
  cov: { static: {}, perTest: {} },
  inf: { static: {}, perTest: {} },
  testId: null,
  hits: 0,
  hitLimit: config.hitLimit,
};
globalThis[GLOBAL] = ns;

let killed = false;
const CONCURRENT = "\\0concurrent";
let running = 0;

beforeEach(({ task, skip, onTestFailed }) => {
  if (killed) skip();
  if (task.concurrent) running++;
  ns.testId = task.concurrent ? CONCURRENT : task.id;
  if (config.active !== null && config.earlyExit) {
    onTestFailed(() => {
      killed = true;
    });
  }
});

afterEach(({ task }) => {
  if (task.concurrent) {
    if (--running === 0) ns.testId = null;
    return;
  }
  ns.testId = null;
  const hits = ns.cov.perTest[task.id];
  if (hits) task.meta.mutatorHits = hits;
  const infected = ns.inf.perTest[task.id];
  if (infected) task.meta.mutatorInfected = infected;
});

afterAll(({}, suite) => {
  const meta = suite.meta;
  meta.mutatorStatic = ns.cov.static;
  const counts = {};
  for (const [keys, n] of ns.modules) {
    for (let i = 0; i < keys.length; i++) {
      if (n[i]) counts[keys[i]] = (counts[keys[i]] ?? 0) + n[i];
    }
  }
  meta.mutatorCounts = counts;
  const shared = ns.cov.perTest[CONCURRENT];
  if (shared) meta.mutatorConcurrent = shared;
  const sharedInfected = ns.inf.perTest[CONCURRENT];
  if (sharedInfected) meta.mutatorConcurrentInfected = sharedInfected;
});
`;

/**
 * Replaces `@mizchi/mutator-vitest`'s Node-coupled `dist/setup.js` with a browser-safe module in Chromium.
 * `@mizchi/mutator-vitest@0.5.5/dist/setup.js` unconditionally imports `node:fs`, `node:module`,
 * `node:path`, and `node:url`, causing Vitest Browser Mode dry runs to fail with exit code 4.
 * Remove once upstream ships a browser-safe setup entrypoint.
 */
export function mutatorBrowserSetupPlugin(): Plugin {
  return {
    name: "veylo:mutator-browser-setup",
    enforce: "pre",
    load(id) {
      const cleanId = id.split("?")[0]?.replaceAll("\\", "/");
      if (!cleanId || !SETUP_ID_RE.test(cleanId)) return;
      return BROWSER_SETUP_CODE;
    },
  };
}

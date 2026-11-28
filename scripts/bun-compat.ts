import type * as ChildProcessModule from "node:child_process";
import { createRequire } from "node:module"; // shortcut: Bun's undici shim ignores Miniflare dispatchers; remove after oven-sh/bun#39247 is fixed.
const shim: unknown = require("undici");
if (shim === null || typeof shim !== "object") throw new Error("Invalid undici module");
const requireMiniflare = createRequire(require.resolve("miniflare/package.json"));
const implementation: unknown = requireMiniflare("undici/index.js");
if (implementation === null || typeof implementation !== "object")
  throw new Error("Invalid undici implementation");
Object.assign(shim, implementation);

// shortcut: Bun's child_process.fork() channel lacks unref(), breaking Vitest 5.1.1's forks watchdog.
const childProcess: typeof ChildProcessModule = require("node:child_process");
const originalFork = childProcess.fork;
const isArgs = (
  value: readonly string[] | ChildProcessModule.ForkOptions | undefined,
): value is readonly string[] => Array.isArray(value);
const compatFork: typeof originalFork = (
  modulePath: string | URL,
  argsOrOptions?: readonly string[] | ChildProcessModule.ForkOptions,
  options?: ChildProcessModule.ForkOptions,
) => {
  const child = isArgs(argsOrOptions)
    ? originalFork(modulePath, argsOrOptions, options)
    : originalFork(modulePath, argsOrOptions);
  const channel: unknown = child.channel;
  if (channel !== null && typeof channel === "object" && !("unref" in channel)) {
    Object.assign(channel, { unref: () => channel });
  }
  return child;
};
childProcess.fork = compatFork;

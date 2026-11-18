import { createRequire } from "node:module"; // shortcut: Bun's undici shim ignores Miniflare dispatchers; remove after oven-sh/bun#39247 is fixed.
const shim: unknown = require("undici");
if (shim === null || typeof shim !== "object") throw new Error("Invalid undici module");
const requireMiniflare = createRequire(require.resolve("miniflare/package.json"));
const implementation: unknown = requireMiniflare("undici/index.js");
if (implementation === null || typeof implementation !== "object")
  throw new Error("Invalid undici implementation");
Object.assign(shim, implementation);

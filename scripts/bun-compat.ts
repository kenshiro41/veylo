import { createRequire } from "node:module";

// shortcut: Bun's undici shim ignores Miniflare dispatchers; remove after oven-sh/bun#39247 is fixed.
const shim = require("undici") as object;
const requireMiniflare = createRequire(require.resolve("miniflare/package.json"));
Object.assign(shim, requireMiniflare("undici/index.js"));

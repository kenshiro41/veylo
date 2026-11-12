import { resolve } from "node:path";

// shortcut: Bun's undici shim ignores Miniflare dispatchers; remove after oven-sh/bun#39247 is fixed.
const shim = require("undici");
Object.assign(shim, require(resolve(import.meta.dir, "../node_modules/undici/index.js")));

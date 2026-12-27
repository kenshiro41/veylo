import { readFileSync } from "node:fs";

const SW_PARTS = [
  "validation.js",
  "fetchers.js",
  "pruning.js",
  "lifecycle.js",
  "fetch.js",
] as const;

export function renderServiceWorkerBody(): string {
  return SW_PARTS.map((file) =>
    readFileSync(new URL(`./sw/${file}`, import.meta.url), "utf8").trim(),
  ).join("\n");
}

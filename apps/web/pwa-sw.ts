import { readFileSync } from "node:fs";

const SW_PARTS = [
  "validation.js",
  "fetchers.js",
  "pruning.js",
  "lifecycle.js",
  "fetch.js",
  "push.js",
] as const;

export function readServiceWorkerParts() {
  return SW_PARTS.map((file) => {
    const url = new URL(`./sw/${file}`, import.meta.url);
    return { url, source: readFileSync(url, "utf8") };
  });
}

export function renderServiceWorkerBody(): string {
  return readServiceWorkerParts()
    .map(({ source }) => source.trim())
    .join("\n");
}

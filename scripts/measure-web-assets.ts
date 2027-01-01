import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { brotliCompressSync, gzipSync } from "node:zlib";
import * as v from "valibot";

export type Asset = { file: string; raw: number; gzip: number; brotli: number };

const reportSchema = v.object({
  viewport: v.number(),
  stage: v.picklist(["initial", "editor"]),
  assets: v.array(v.string()),
});

export function totals(assets: Asset[]) {
  return [".js", ".css"].map((extension) => {
    const selected = assets.filter(({ file }) => file.endsWith(extension));
    return {
      extension,
      raw: selected.reduce((sum, asset) => sum + asset.raw, 0),
      gzip: selected.reduce((sum, asset) => sum + asset.gzip, 0),
      brotli: selected.reduce((sum, asset) => sum + asset.brotli, 0),
    };
  });
}

function readReport(path: string) {
  return v.parse(reportSchema, JSON.parse(readFileSync(path, "utf8")));
}

function resolveAssets(paths: string[], assets: Map<string, Asset>) {
  return [...new Set(paths)].map((path) => {
    const asset = assets.get(decodeURIComponent(path));
    if (!asset) throw new Error(`Reported asset is missing from the build: ${path}`);
    return asset;
  });
}

function summarize(assets: Asset[]) {
  return { files: assets.map(({ file }) => file), totals: totals(assets) };
}

function measureStages(assets: Asset[], initialPath?: string, editorPath?: string) {
  if (!initialPath || !editorPath) throw new Error("Provide both initial and editor asset reports");
  const initial = readReport(initialPath);
  const editor = readReport(editorPath);
  if (initial.stage !== "initial" || editor.stage !== "editor" || initial.viewport !== editor.viewport)
    throw new Error("Expected initial and editor reports for the same viewport");
  const byPath = new Map(assets.map((asset) => [`/${asset.file}`, asset]));
  const initialAssets = resolveAssets(initial.assets, byPath);
  const editorAssets = resolveAssets(editor.assets, byPath);
  const initialFiles = new Set(initialAssets.map(({ file }) => file));
  return {
    viewport: initial.viewport,
    initial: summarize(initialAssets),
    editorJourney: summarize(editorAssets),
    additional: summarize(editorAssets.filter(({ file }) => !initialFiles.has(file))),
  };
}

export function measureWebAssets(directory: string, initialPath?: string, editorPath?: string) {
  const files = [...new Bun.Glob("**/*.{js,css}").scanSync({ cwd: directory })].toSorted();
  if (files.length === 0) throw new Error("No JS or CSS assets found. Build first.");

  const assets = files.map((file) => {
    const bytes = readFileSync(resolve(directory, file));
    return {
      file,
      raw: bytes.length,
      gzip: gzipSync(bytes).length,
      brotli: brotliCompressSync(bytes).length,
    };
  });
  const stages = initialPath || editorPath ? measureStages(assets, initialPath, editorPath) : null;
  return { assets, totals: totals(assets), ...(stages && { stages }) };
}

if (import.meta.main) {
  const [directoryArg, initialPath, editorPath] = process.argv.slice(2);
  const directory = resolve(directoryArg ?? "apps/web/.cloudflare/output/v1/workers/default/assets");
  console.log(JSON.stringify(measureWebAssets(directory, initialPath, editorPath), null, 2));
}

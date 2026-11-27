import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { brotliCompressSync, gzipSync } from "node:zlib";

const directory = resolve(process.argv[2] ?? "apps/web/dist/client");
const files = [...new Bun.Glob("**/*.{js,css}").scanSync({ cwd: directory })].sort();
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
const totals = [".js", ".css"].map((extension) => {
  const selected = assets.filter(({ file }) => file.endsWith(extension));
  return {
    extension,
    raw: selected.reduce((sum, asset) => sum + asset.raw, 0),
    gzip: selected.reduce((sum, asset) => sum + asset.gzip, 0),
    brotli: selected.reduce((sum, asset) => sum + asset.brotli, 0),
  };
});
console.log(JSON.stringify({ assets, totals }, null, 2));

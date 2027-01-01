import { plugin } from "bun";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";

export const MUTATOR_RUNTIME_FILTER = /mutator-vitest.*[\\/]runtime\.(?:js|ts)$/;

const FIND_PACKAGE_JSON_IMPORT_RE =
  /import\s*\{[^}]*findPackageJSON[^}]*\}\s*from\s*["']node:module["'];?/;

const FIND_PACKAGE_JSON_POLYFILL = [
  'import { createRequire } from "node:module";',
  "const findPackageJSON = (specifier, parent) => {",
  "  try {",
  '    return createRequire(parent).resolve(`${specifier}/package.json`);',
  "  } catch {",
  "    return undefined;",
  "  }",
  "};",
].join("\n");

export function patchMutatorRuntimeSource(source: string): string {
  return source.replace(FIND_PACKAGE_JSON_IMPORT_RE, FIND_PACKAGE_JSON_POLYFILL);
}

if (import.meta.main) {
  const requireHere = createRequire(import.meta.url);
  const nodeModule = requireHere("node:module") as { findPackageJSON?: unknown };

  // shortcut: @mizchi/mutator-vitest@0.5.5/dist/runtime.js imports `findPackageJSON` from `node:module`,
  // which Bun 1.5.0 does not export (`SyntaxError` on `--only` / Vitest session startup).
  // Remove this wrapper once upstream removes the `findPackageJSON` dependency or Bun implements it.
  if (typeof nodeModule.findPackageJSON !== "function") {
    plugin({
      name: "veylo:mutator-bun-compat",
      setup(build) {
        build.onLoad({ filter: MUTATOR_RUNTIME_FILTER }, (args) => {
          const source = readFileSync(args.path, "utf8");
          return {
            contents: patchMutatorRuntimeSource(source),
            loader: args.path.endsWith(".ts") ? "ts" : "js",
          };
        });
      },
    });
  }

  const mutatorPackageDir = dirname(requireHere.resolve("@mizchi/mutator/package.json"));
  const cliPath = resolve(mutatorPackageDir, "dist/cli.js");
  // Preserve per-file mutation coverage even for suites that normally share modules.
  process.env.VEYLO_MUTATION_ISOLATE = "1";
  process.argv = [process.execPath, cliPath, ...process.argv.slice(2)];
  await import(cliPath);
}

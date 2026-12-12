import { plugin } from "bun";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";

const requireHere = createRequire(import.meta.url);
const nodeModule = requireHere("node:module") as { findPackageJSON?: unknown };

// shortcut: @mizchi/mutator-vitest@0.5.5/dist/runtime.js imports `findPackageJSON` from `node:module`,
// which Bun 1.4.5 does not export (`SyntaxError` on `--only` / Vitest session startup).
// Remove this wrapper once upstream removes the `findPackageJSON` dependency or Bun implements it.
if (typeof nodeModule.findPackageJSON !== "function") {
  plugin({
    name: "veylo:mutator-bun-compat",
    setup(build) {
      build.onLoad({ filter: /mutator-vitest.*[\\/]runtime\.(?:js|ts)$/ }, (args) => {
        const source = readFileSync(args.path, "utf8");
        const patched = source.replace(
          /import\s*\{[^}]*findPackageJSON[^}]*\}\s*from\s*["']node:module["'];?/,
          [
            'import { createRequire } from "node:module";',
            "const findPackageJSON = (specifier, parent) => {",
            "  try {",
            '    return createRequire(parent).resolve(`${specifier}/package.json`);',
            "  } catch {",
            "    return undefined;",
            "  }",
            "};",
          ].join("\n"),
        );
        return { contents: patched, loader: args.path.endsWith(".ts") ? "ts" : "js" };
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

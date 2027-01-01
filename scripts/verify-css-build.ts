import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import * as v from "valibot";

const record = v.object({
  identity: v.string(),
  scoped: v.pipe(v.string(), v.regex(/^_[A-Za-z0-9_-]{6}$/u)),
});

export function readMappings(path: string): [string, string][] {
  const identities = new Map<string, string>();
  const owners = new Map<string, string>();
  for (const line of readFileSync(path, "utf8").trim().split("\n")) {
    const { identity, scoped } = v.parse(record, JSON.parse(line));
    const owner = owners.get(scoped);
    const previous = identities.get(identity);
    if (owner !== undefined && owner !== identity)
      throw new Error(`Cross-environment collision: ${owner} and ${identity}`);
    if (previous !== undefined && previous !== scoped)
      throw new Error(`Inconsistent CSS class: ${identity}`);
    owners.set(scoped, identity);
    identities.set(identity, scoped);
  }
  return [...identities.entries()].sort(([a], [b]) => a.localeCompare(b));
}

export function emittedNames(directory: string, mappings: [string, string][]) {
  const files = [...new Bun.Glob("**/*.{js,css}").scanSync({ cwd: directory })];
  const css = files
    .filter((file) => file.endsWith(".css"))
    .map((file) => readFileSync(resolve(directory, file), "utf8"))
    .join("\n");
  const js = files
    .filter((file) => file.endsWith(".js"))
    .map((file) => readFileSync(resolve(directory, file), "utf8"))
    .join("\n");
  if (!css || !js) throw new Error("Missing client build artifacts");
  return mappings.map(([identity, scoped]) => ({
    identity,
    css: new RegExp(`\\.${scoped}(?![A-Za-z0-9_-])`, "u").test(css),
    js: js.includes(scoped),
  }));
}

export function verifyCssBuild(
  firstAudit: string,
  firstClient: string,
  secondAudit: string,
  secondClient: string,
) {
  const first = readMappings(firstAudit);
  const second = readMappings(secondAudit);
  if (JSON.stringify(first) !== JSON.stringify(second))
    throw new Error("CSS mappings differ across independent builds");
  const firstNames = emittedNames(firstClient, first);
  const secondNames = emittedNames(secondClient, second);
  if (JSON.stringify(firstNames) !== JSON.stringify(secondNames))
    throw new Error("Emitted CSS module class usage differs across builds");
  const loading = firstNames.find(({ identity }) => identity === "src/ui/loading.module.css:loading");
  if (!loading?.css || !loading.js) throw new Error("Loading class missing from client CSS or JS");
  return { mappings: first, emitted: firstNames };
}

if (import.meta.main) {
  const [firstAudit, firstClient, secondAudit, secondClient] = process.argv.slice(2);
  if (!firstAudit || !firstClient || !secondAudit || !secondClient) {
    throw new Error("Usage: verify-css-build.ts FIRST_AUDIT FIRST_CLIENT SECOND_AUDIT SECOND_CLIENT");
  }
  console.log(
    JSON.stringify(verifyCssBuild(firstAudit, firstClient, secondAudit, secondClient), null, 2),
  );
}

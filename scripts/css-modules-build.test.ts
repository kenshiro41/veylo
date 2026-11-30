import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build, createServer, type BuildOptions } from "vite";
import { expect, test } from "vite-plus/test";
import { cssModulesConfig, scopedCssName } from "../apps/web/css-modules";

const root = fileURLToPath(new URL("../apps/web/", import.meta.url));

async function compile(entry: string, ssr: boolean) {
  const options: BuildOptions = ssr
    ? { ssr: entry }
    : { lib: { entry, formats: ["es"], fileName: "entry" } };
  const result = await build({
    root,
    configFile: false,
    css: cssModulesConfig(root, true),
    build: { ...options, write: false, cssMinify: "lightningcss" },
  });
  const outputs = Array.isArray(result) ? result : [result];
  const code: string[] = [];
  const css: string[] = [];
  for (const output of outputs) {
    if (!("output" in output)) throw new Error("Expected Vite build artifacts");
    for (const file of output.output) {
      if (file.type === "chunk") code.push(file.code);
      else if (file.fileName.endsWith(".css")) css.push(String(file.source));
    }
  }
  return { code: code.join("\n"), css: css.join("\n") };
}

function names(code: string) {
  return [...new Set([...code.matchAll(/["'](_[A-Za-z0-9_-]{6})["']/gu)].map((m) => m[1]))].sort();
}

function writeEntry(directory: string, side: string) {
  writeFileSync(join(directory, `${side}.module.css`), ".loading { color: red; }\n");
  const entry = join(directory, `${side}.ts`);
  writeFileSync(
    entry,
    `import shared from "../src/ui/loading.module.css";\n` +
      `import local from "./${side}.module.css";\n` +
      "export const classes = [shared.loading, local.loading];\n",
  );
  return entry;
}

test("actual client and SSR artifacts share stable names across independent Vite builds", async () => {
  const directory = mkdtempSync(join(root, ".css-check-"));
  try {
    const clientEntry = writeEntry(directory, "client");
    const serverEntry = writeEntry(directory, "server");
    const client = await compile(clientEntry, false);
    const server = await compile(serverEntry, true);
    const rebuilt = await compile(clientEntry, false);
    const clientNames = names(client.code);
    const serverNames = names(server.code);
    const expected = scopedCssName(root, true);
    const shared = expected("loading", join(root, "src/ui/loading.module.css"));
    const clientOnly = expected("loading", join(directory, "client.module.css"));
    const serverOnly = expected("loading", join(directory, "server.module.css"));
    expect(clientNames).toEqual([shared, clientOnly].sort());
    expect(serverNames).toEqual([shared, serverOnly].sort());
    expect(clientNames.filter((name) => serverNames.includes(name))).toHaveLength(1);
    expect(new Set([...clientNames, ...serverNames]).size).toBe(3);
    expect(names(rebuilt.code)).toEqual(clientNames);
    for (const name of clientNames) {
      expect(client.css).toContain(`.${name}`);
      expect(rebuilt.css).toContain(`.${name}`);
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}, 60000);

test("actual Vite development transformation uses readable class names", async () => {
  const server = await createServer({
    root,
    configFile: false,
    css: cssModulesConfig(root, false),
    server: { middlewareMode: true, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  try {
    const result = await server.transformRequest("/src/ui/loading.module.css?import");
    expect(result?.code).toMatch(/loading__loading__[A-Za-z0-9_-]{6}/u);
  } finally {
    await server.close();
  }
});

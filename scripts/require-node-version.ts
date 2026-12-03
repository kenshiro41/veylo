const expected = (await Bun.file(new URL("../.node-version", import.meta.url)).text()).trim();
const node = Bun.which("node");
const result = node ? Bun.spawnSync([node, "--version"], { stdout: "pipe", stderr: "pipe" }) : undefined;
const actual = result?.success ? result.stdout.toString().trim() : undefined;

if (actual !== `v${expected}`) {
  console.error(`Node.js ${expected} is required for this command (found ${actual ?? "none"}). Use .node-version to select the runtime.`);
  process.exit(1);
}

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { arch, platform } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const baselineDir = fileURLToPath(new URL("./ui-visual.spec.ts-snapshots/", import.meta.url));
const manifest = join(baselineDir, "environment.json");

function fontCommand(command: string, args: string[]) {
  return execFileSync(command, args, {
    encoding: "utf8",
    env: { ...process.env, LC_ALL: "C" },
    maxBuffer: 16 * 1024 * 1024,
  }).trim();
}

function fontFingerprint() {
  const paths = [
    ...new Set(fontCommand("fc-list", ["--format=%{file}\\n"]).split("\n")),
  ].toSorted();
  if (!paths.length || paths.includes("")) throw new Error("No fontconfig fonts found");
  const hash = createHash("sha256");
  for (const path of paths) {
    hash.update(JSON.stringify(path));
    hash.update(createHash("sha256").update(readFileSync(path)).digest("hex"));
  }
  for (const pattern of [
    "sans-serif",
    "serif",
    "monospace",
    "sans-serif:lang=ja",
    "serif:lang=ja",
    "emoji",
  ]) {
    hash.update(fontCommand("fc-match", ["--sort", "--format=%{file}:%{index}\\n", pattern]));
  }
  hash.update(fontCommand("fc-conflist", []));
  return hash.digest("hex");
}

export function verifyVisualEnvironment(chromium: string, update: boolean) {
  if (platform() !== "linux" || process.env.VEYLO_VISUAL_CONTAINER !== "1") {
    throw new Error("Run visual comparisons with bun run test:visual");
  }
  const current =
    JSON.stringify(
      {
        schema: 2,
        platform: platform(),
        arch: arch(),
        os: readFileSync("/etc/os-release", "utf8")
          .split("\n")
          .filter((line) => /^(ID|VERSION_ID)=/.test(line))
          .join("\n"),
        chromium,
        fonts: fontFingerprint(),
      },
      null,
      2,
    ) + "\n";
  if (existsSync(manifest)) {
    if (readFileSync(manifest, "utf8") !== current) {
      throw new Error(
        "Visual environment differs; review the container version and run test:visual:rebaseline",
      );
    }
    return;
  }
  if (!update)
    throw new Error("Missing visual environment manifest; initialize with test:visual:update");
  if (existsSync(baselineDir) && readdirSync(baselineDir).some((name) => name.endsWith(".png"))) {
    throw new Error(
      "Existing baselines have no environment manifest; review and regenerate them together",
    );
  }
  mkdirSync(baselineDir, { recursive: true });
  writeFileSync(manifest, current, { flag: "wx" });
}

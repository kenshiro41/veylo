import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { arch, platform } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const baselineDir =
  process.env.VEYLO_VISUAL_BASELINE_DIR ??
  fileURLToPath(new URL("./ui-visual.spec.ts-snapshots/", import.meta.url));
const manifest = join(baselineDir, "environment.json");

function fontFingerprint() {
  return [
    "sans-serif:lang=en",
    "sans-serif:lang=ja",
    "serif:lang=en",
    "serif:lang=ja",
    "monospace",
    "Inter",
    "Noto Sans JP:lang=ja",
    "Georgia",
    "emoji",
  ].map((pattern) => {
    const path = execFileSync("fc-match", ["--format=%{file}", pattern], {
      encoding: "utf8",
      env: { ...process.env, LC_ALL: "C" },
    }).trim();
    if (!path) throw new Error(`No fontconfig match: ${pattern}`);
    return {
      pattern,
      sha256: createHash("sha256").update(readFileSync(path)).digest("hex"),
    };
  });
}

export function verifyVisualEnvironment(chromium: string, update: boolean) {
  if (platform() !== "linux") throw new Error("Visual baselines require Linux and fontconfig");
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
        "Visual environment differs; restore the recorded environment or run test:visual:rebaseline",
      );
    }
    return;
  }
  if (!update) {
    throw new Error("Missing visual environment manifest; initialize with test:visual:rebaseline");
  }
  if (existsSync(baselineDir) && readdirSync(baselineDir).some((name) => name.endsWith(".png"))) {
    throw new Error("Existing baselines have no manifest; run test:visual:rebaseline");
  }
  mkdirSync(baselineDir, { recursive: true });
  writeFileSync(manifest, current, { flag: "wx" });
}

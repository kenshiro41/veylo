import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as v from "valibot";
import { vapidAuthorization } from "../packages/crypto/src/index.ts";
import {
  generateVapidKeyPair,
  parsePushSecretsArgs,
  setupPushSecrets,
} from "./setup-push-secrets.ts";

const recordedCallSchema = v.object({
  args: v.array(v.string()),
  secretPath: v.string(),
  fileMode: v.number(),
  value: v.string(),
});

const recordedCallsSchema = v.array(recordedCallSchema);

let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "veylo-push-setup-test-"));
  await Bun.write(
    `${root}/package.json`,
    JSON.stringify({
      scripts: {
        cf: "bun record.ts",
      },
    }),
  );
  await Bun.write(
    `${root}/record.ts`,
    `
    import { existsSync, statSync } from "node:fs";
    const args = process.argv.slice(2);
    const fileIndex = args.indexOf("--text:file");
    const secretPath = fileIndex >= 0 ? args[fileIndex + 1] : "";
    const value = secretPath ? await Bun.file(secretPath).text() : "";
    const fileMode = secretPath ? statSync(secretPath).mode & 0o777 : 0;
    const prev = existsSync("recorded.json") ? await Bun.file("recorded.json").json() : [];
    prev.push({ args, secretPath, fileMode, value });
    await Bun.write("recorded.json", JSON.stringify(prev));
    if (process.env.MOCK_CF_FAIL === "1") process.exit(1);
    `,
  );
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

test("parsePushSecretsArgs parses flags and defaults", () => {
  expect(parsePushSecretsArgs([])).toEqual({
    worker: undefined,
    mode: "prod",
    subject: undefined,
    dryRun: false,
    help: false,
  });
  expect(
    parsePushSecretsArgs([
      "--mode",
      "dev",
      "--worker",
      "custom-worker",
      "--subject",
      "mailto:ops@example.com",
      "--dry-run",
    ]),
  ).toEqual({
    worker: "custom-worker",
    mode: "dev",
    subject: "mailto:ops@example.com",
    dryRun: true,
    help: false,
  });
  expect(() => parsePushSecretsArgs(["--mode", "staging"])).toThrow("--mode");
});

test("generates a valid VAPID key pair, registers secrets via cf update --text:file, and removes temp files", async () => {
  const result = await setupPushSecrets(root, { env: {} });
  expect(result.worker).toBe("veylo");
  expect(result.subject).toBe("https://veylo.ken41.com");
  expect(result.generated).toBe(true);
  expect(result.dryRun).toBe(false);

  const recorded = v.parse(recordedCallsSchema, await Bun.file(`${root}/recorded.json`).json());
  expect(recorded).toHaveLength(3);

  const values = new Map<string, string>();
  for (const call of recorded) {
    const name = call.args[3] ?? "";
    expect(call.args.slice(0, 3)).toEqual(["workers", "secrets", "update"]);
    expect(call.args.slice(4, 10)).toEqual([
      "--worker",
      "veylo",
      "--type",
      "secret_text",
      "--text:file",
      call.secretPath,
    ]);
    expect(call.args).not.toContain("--dry-run");
    expect(call.fileMode).toBe(0o600);
    expect(existsSync(call.secretPath)).toBe(false);
    values.set(name, call.value);
  }

  expect(values.get("VAPID_PUBLIC_KEY")).toBe(result.publicKey);
  expect(values.get("VAPID_SUBJECT")).toBe("https://veylo.ken41.com");

  const auth = await vapidAuthorization("https://web.push.apple.com/test", {
    publicKey: values.get("VAPID_PUBLIC_KEY") ?? "",
    privateKey: values.get("VAPID_PRIVATE_KEY") ?? "",
    subject: values.get("VAPID_SUBJECT") ?? "",
  });
  expect(auth).toMatch(/^vapid t=.+, k=/);
});

test("uses existing VAPID env vars, respects --dry-run and --subject, and cleans up on failure", async () => {
  const pair = await generateVapidKeyPair();
  const result = await setupPushSecrets(root, {
    mode: "dev",
    subject: "mailto:push@example.com",
    dryRun: true,
    env: {
      VAPID_PUBLIC_KEY: pair.publicKey,
      VAPID_PRIVATE_KEY: pair.privateKey,
    },
  });
  expect(result).toEqual({
    worker: "veylo-dev",
    subject: "mailto:push@example.com",
    publicKey: pair.publicKey,
    generated: false,
    dryRun: true,
  });
  const recorded = v.parse(recordedCallsSchema, await Bun.file(`${root}/recorded.json`).json());
  expect(recorded).toHaveLength(3);
  for (const call of recorded) {
    expect(call.args).toContain("--dry-run");
    expect(call.args).toContain("veylo-dev");
  }
  expect(recorded.map((call) => [call.args[3], call.value])).toEqual([
    ["VAPID_PUBLIC_KEY", pair.publicKey],
    ["VAPID_PRIVATE_KEY", pair.privateKey],
    ["VAPID_SUBJECT", "mailto:push@example.com"],
  ]);

  await rm(`${root}/recorded.json`, { force: true });
  await expect(
    setupPushSecrets(root, {
      env: {
        VAPID_PUBLIC_KEY: pair.publicKey,
        VAPID_PRIVATE_KEY: pair.privateKey,
        MOCK_CF_FAIL: "1",
      },
    }),
  ).rejects.toThrow("cf workers secrets update VAPID_PUBLIC_KEY failed (1)");
  const failedRecorded = v.parse(
    recordedCallsSchema,
    await Bun.file(`${root}/recorded.json`).json(),
  );
  expect(failedRecorded).toHaveLength(1);
  await expect(stat(failedRecorded[0]?.secretPath ?? "")).rejects.toThrow();
});

test("rejects partial or invalid VAPID configuration before calling cf", async () => {
  await expect(
    setupPushSecrets(root, { env: { VAPID_PUBLIC_KEY: "only-public" } }),
  ).rejects.toThrow("両方指定");
  await expect(
    setupPushSecrets(root, {
      subject: "http://insecure.example.com",
      env: {},
    }),
  ).rejects.toThrow("VAPID 連絡先が不正です");
  expect(existsSync(`${root}/recorded.json`)).toBe(false);
});

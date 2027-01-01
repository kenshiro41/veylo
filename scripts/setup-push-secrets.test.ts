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

const secretEntrySchema = v.object({
  name: v.string(),
  type: v.literal("secret_text"),
  text: v.string(),
});

const recordedSchema = v.object({
  args: v.array(v.string()),
  secretPath: v.string(),
  fileMode: v.number(),
  payload: v.object({
    secrets: v.object({
      VAPID_PUBLIC_KEY: secretEntrySchema,
      VAPID_PRIVATE_KEY: secretEntrySchema,
      VAPID_SUBJECT: secretEntrySchema,
    }),
  }),
});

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
    import { statSync } from "node:fs";
    const args = process.argv.slice(2);
    const fileIndex = args.indexOf("--file");
    const secretPath = fileIndex >= 0 ? args[fileIndex + 1] : "";
    const payload = secretPath ? await Bun.file(secretPath).json() : null;
    const fileMode = secretPath ? statSync(secretPath).mode & 0o777 : 0;
    await Bun.write("recorded.json", JSON.stringify({ args, secretPath, fileMode, payload }));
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

test("generates a valid VAPID key pair, registers secrets via cf bulk-edit, and removes the temp file", async () => {
  const result = await setupPushSecrets(root, { env: {} });
  expect(result.worker).toBe("veylo");
  expect(result.subject).toBe("https://veylo.ken41.com");
  expect(result.generated).toBe(true);
  expect(result.dryRun).toBe(false);

  const recorded = v.parse(recordedSchema, await Bun.file(`${root}/recorded.json`).json());
  expect(recorded.args.slice(0, 5)).toEqual([
    "workers",
    "secrets",
    "bulk-edit",
    "--worker",
    "veylo",
  ]);
  expect(recorded.args[5]).toBe("--file");
  expect(recorded.args[6]).toBe(recorded.secretPath);
  expect(recorded.args).not.toContain("--dry-run");
  expect(recorded.fileMode).toBe(0o600);
  expect(existsSync(recorded.secretPath)).toBe(false);

  const { VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY, VAPID_SUBJECT } = recorded.payload.secrets;
  expect(VAPID_PUBLIC_KEY.name).toBe("VAPID_PUBLIC_KEY");
  expect(VAPID_PUBLIC_KEY.text).toBe(result.publicKey);
  expect(VAPID_PRIVATE_KEY.name).toBe("VAPID_PRIVATE_KEY");
  expect(VAPID_SUBJECT).toEqual({
    name: "VAPID_SUBJECT",
    type: "secret_text",
    text: "https://veylo.ken41.com",
  });

  const auth = await vapidAuthorization("https://web.push.apple.com/test", {
    publicKey: VAPID_PUBLIC_KEY.text,
    privateKey: VAPID_PRIVATE_KEY.text,
    subject: VAPID_SUBJECT.text,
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
  const recorded = v.parse(recordedSchema, await Bun.file(`${root}/recorded.json`).json());
  expect(recorded.args).toContain("--dry-run");
  expect(recorded.payload.secrets.VAPID_PUBLIC_KEY.text).toBe(pair.publicKey);
  expect(recorded.payload.secrets.VAPID_PRIVATE_KEY.text).toBe(pair.privateKey);
  expect(recorded.payload.secrets.VAPID_SUBJECT.text).toBe("mailto:push@example.com");

  await expect(
    setupPushSecrets(root, {
      env: {
        VAPID_PUBLIC_KEY: pair.publicKey,
        VAPID_PRIVATE_KEY: pair.privateKey,
        MOCK_CF_FAIL: "1",
      },
    }),
  ).rejects.toThrow("cf workers secrets bulk-edit failed (1)");
  const failedRecorded = v.parse(recordedSchema, await Bun.file(`${root}/recorded.json`).json());
  await expect(stat(failedRecorded.secretPath)).rejects.toThrow();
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

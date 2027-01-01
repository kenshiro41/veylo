import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { deploymentSettings } from "../apps/web/deployment-settings.ts";
import { encode, vapidAuthorization } from "../packages/crypto/src/index.ts";

export interface PushSecretsOptions {
  worker?: string;
  mode?: "prod" | "dev";
  subject?: string;
  dryRun?: boolean;
  env?: Record<string, string | undefined>;
}

export interface PushSecretsResult {
  worker: string;
  subject: string;
  publicKey: string;
  generated: boolean;
  dryRun: boolean;
}

const VALIDATION_ENDPOINT = "https://web.push.apple.com/veylo-vapid-check";

export async function generateVapidKeyPair(): Promise<{ publicKey: string; privateKey: string }> {
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
    "sign",
    "verify",
  ]);
  const rawPublic = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
  const jwkPrivate = await crypto.subtle.exportKey("jwk", pair.privateKey);
  if (!jwkPrivate.d) throw new Error("VAPID 秘密鍵の生成に失敗しました。");
  return {
    publicKey: encode(rawPublic),
    privateKey: jwkPrivate.d,
  };
}

function buildBulkSecretsPayload(secrets: Record<string, string>) {
  return {
    secrets: Object.fromEntries(
      Object.entries(secrets).map(([name, text]) => [name, { name, type: "secret_text", text }]),
    ),
  };
}

function resolveMode(mode: string | undefined): "prod" | "dev" {
  if (!mode || mode === "prod") return "prod";
  if (mode === "dev") return "dev";
  throw new Error(`--mode には prod または dev を指定してください（指定値: ${mode}）。`);
}

export function parsePushSecretsArgs(argv: string[]): PushSecretsOptions & { help: boolean } {
  const { values } = parseArgs({
    args: argv,
    options: {
      worker: { type: "string" },
      mode: { type: "string" },
      subject: { type: "string" },
      "dry-run": { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
    strict: true,
    allowPositionals: false,
  });
  return {
    worker: values.worker,
    mode: resolveMode(values.mode),
    subject: values.subject,
    dryRun: values["dry-run"],
    help: values.help,
  };
}

export async function setupPushSecrets(
  root: string,
  options: PushSecretsOptions = {},
): Promise<PushSecretsResult> {
  const env = options.env ?? process.env;
  const production = (options.mode ?? "prod") === "prod";
  const settings = deploymentSettings(production);
  const worker = options.worker?.trim() || settings.name;
  const subject = (options.subject ?? env.VAPID_SUBJECT ?? settings.vars.APP_ORIGIN).trim();
  const envPublic = env.VAPID_PUBLIC_KEY?.trim();
  const envPrivate = env.VAPID_PRIVATE_KEY?.trim();
  if (Boolean(envPublic) !== Boolean(envPrivate)) {
    throw new Error(
      "VAPID_PUBLIC_KEY と VAPID_PRIVATE_KEY は両方指定するか、両方未指定にして自動生成してください。",
    );
  }
  const generated = !envPublic;
  const keys =
    envPublic && envPrivate
      ? { publicKey: envPublic, privateKey: envPrivate }
      : await generateVapidKeyPair();

  await vapidAuthorization(VALIDATION_ENDPOINT, { ...keys, subject });

  const dryRun = Boolean(options.dryRun);
  const secretDir = await mkdtemp(join(tmpdir(), "veylo-push-secrets-"));
  const secretPath = join(secretDir, "secrets.json");
  try {
    const payload = buildBulkSecretsPayload({
      VAPID_PUBLIC_KEY: keys.publicKey,
      VAPID_PRIVATE_KEY: keys.privateKey,
      VAPID_SUBJECT: subject,
    });
    await writeFile(secretPath, JSON.stringify(payload), { mode: 0o600 });
    const args = [
      process.execPath,
      "run",
      "cf",
      "workers",
      "secrets",
      "bulk-edit",
      "--worker",
      worker,
      "--file",
      secretPath,
      ...(dryRun ? ["--dry-run"] : []),
    ];
    const child = Bun.spawn(args, {
      cwd: root,
      env,
      stdin: "ignore",
      stdout: "inherit",
      stderr: "inherit",
    });
    const status = await child.exited;
    if (status !== 0) {
      throw new Error(`cf workers secrets bulk-edit failed (${status})`);
    }
  } finally {
    await rm(secretDir, { recursive: true, force: true });
  }

  return {
    worker,
    subject,
    publicKey: keys.publicKey,
    generated,
    dryRun,
  };
}

const USAGE = `Usage: bun run push:setup [--mode prod|dev] [--worker <name>] [--subject <mailto:...|https://...>] [--dry-run]

VAPID 鍵ペア（未指定時は自動生成）と連絡先を cf CLI の workers secrets bulk-edit で
Cloudflare Worker の Secret として一括登録します。

Environment variables (optional):
  VAPID_PUBLIC_KEY   既存の P-256 公開鍵（65 バイト Base64URL、VAPID_PRIVATE_KEY と併用）
  VAPID_PRIVATE_KEY  既存の P-256 秘密鍵スカラー（32 バイト Base64URL、VAPID_PUBLIC_KEY と併用）
  VAPID_SUBJECT      連絡先（mailto: または HTTPS URL。既定は対象環境の APP_ORIGIN）
`;

if (import.meta.main) {
  try {
    const parsed = parsePushSecretsArgs(process.argv.slice(2));
    if (parsed.help) {
      console.log(USAGE);
    } else {
      const result = await setupPushSecrets(resolve(import.meta.dir, ".."), parsed);
      const modeLabel = result.dryRun ? "Dry-run 完了" : "登録完了";
      const keyLabel = result.generated ? "新規生成" : "環境変数から指定";
      console.log(
        `${modeLabel}: worker=${result.worker} subject=${result.subject} key=${keyLabel} publicKey=${result.publicKey}`,
      );
      if (!result.dryRun) {
        console.log("鍵を変更した場合は、各ブラウザーでプッシュ通知を再購読してください。");
      }
    }
  } catch (error) {
    console.error(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}

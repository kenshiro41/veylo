import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import * as v from "valibot";
import { deploymentSettings } from "../apps/web/deployment-settings.ts";
import { turnstileOrigin } from "../packages/shared/src/turnstile";
import type { DeploymentConfig } from "./deploy-config";

const widgetSchema = v.object({
  name: v.string(),
  sitekey: v.string(),
  secret: v.optional(v.string()),
  domains: v.array(v.string()),
  mode: v.optional(v.string()),
  clearance_level: v.optional(v.string()),
});
type TurnstileWidget = v.InferOutput<typeof widgetSchema>;
const databaseFieldsSchema = v.object({ uuid: v.optional(v.string()), name: v.optional(v.string()) });
const databaseSchema = v.pipe(
  v.custom<v.InferInput<typeof databaseFieldsSchema>>(
    (input) => input !== null && typeof input === "object" && !Array.isArray(input),
  ),
  databaseFieldsSchema,
);

class CloudflareApiError extends Error {
  readonly status: number;
  readonly path: string;
  readonly method: string;
  constructor(method: string, path: string, status: number, detail: string) {
    super(`Cloudflare ${path}: ${detail}`);
    this.name = "CloudflareApiError";
    this.status = status;
    this.path = path;
    this.method = method;
  }
}

function cloudflareApi(accountId: string, token: string) {
  return async function api<TSchema extends v.GenericSchema>(
    path: string,
    schema: TSchema,
    body?: Record<string, unknown>,
    method: "GET" | "POST" | "PUT" = body ? "POST" : "GET",
  ): Promise<v.InferOutput<TSchema> | null> {
    const response = await fetch(
      `https://api.cloudflare.com/client/v4/accounts/${accountId}/${path}`,
      {
        method,
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(30000),
      },
    );
    if (response.status === 404 && !body) return null;
    const data = v.parse(
      v.object({
        success: v.boolean(),
        result: v.optional(v.unknown()),
        errors: v.optional(v.array(v.object({ message: v.string() }))),
      }),
      await response.json(),
    );
    if (!response.ok || !data.success) {
      const detail =
        data.errors?.map((error) => error.message).join(", ") || String(response.status);
      throw new CloudflareApiError(method, path, response.status, detail);
    }
    return v.parse(schema, data.result);
  };
}
type CloudflareApi = ReturnType<typeof cloudflareApi>;

function productionOrigin(appOrigin: string) {
  const origin = new URL(appOrigin);
  if (
    origin.protocol !== "https:" ||
    origin.origin !== appOrigin ||
    ["localhost", "127.0.0.1", "[::1]"].includes(origin.hostname) ||
    /(^|\.)example\.com$/.test(origin.hostname)
  )
    throw new Error(
      "APP_ORIGIN には公開先の正確な HTTPS オリジンを指定してください（末尾の / は不要）。",
    );
  return origin;
}

async function findTurnstileWidget(
  api: CloudflareApi,
  hostname: string,
): Promise<{ exact?: TurnstileWidget; named?: TurnstileWidget }> {
  let named: TurnstileWidget | undefined;
  for (let page = 1; ; page++) {
    const widgets = await api(
      `challenges/widgets?per_page=100&page=${page}`,
      v.array(widgetSchema),
    );
    if (!widgets) throw new Error("Turnstile Widget の一覧取得に失敗しました。");
    const exact = widgets.find(
      (widget) => widget.name === "Veylo" && widget.domains.includes(hostname),
    );
    if (exact) return { exact };
    named ??= widgets.find((widget) => widget.name === "Veylo");
    if (widgets.length < 100) return { named };
  }
}

async function ensureTurnstileWidget(
  api: CloudflareApi,
  hostname: string,
  named: TurnstileWidget | undefined,
) {
  try {
    if (named) {
      const updated = await api(
        `challenges/widgets/${encodeURIComponent(named.sitekey)}`,
        widgetSchema,
        {
          name: named.name,
          domains: [...named.domains, hostname],
          mode: named.mode ?? "managed",
          clearance_level: named.clearance_level ?? "no_clearance",
        },
        "PUT",
      );
      return updated?.secret
        ? updated
        : await api(`challenges/widgets/${encodeURIComponent(named.sitekey)}`, widgetSchema);
    }
    return await api("challenges/widgets", widgetSchema, {
      name: "Veylo",
      domains: [hostname],
      mode: "managed",
      clearance_level: "no_clearance",
    });
  } catch (error) {
    if (error instanceof CloudflareApiError && (error.status === 401 || error.status === 403)) {
      const guidance = named
        ? `Cloudflare ダッシュボードで既存の「Veylo」Turnstile Widget の許可ドメインに ${hostname} を追加するか、CLOUDFLARE_API_TOKEN に Turnstile: Edit 権限を付与してください。`
        : `Cloudflare ダッシュボードで許可ドメイン ${hostname} の「Veylo」Turnstile Widget を作成するか、CLOUDFLARE_API_TOKEN に Turnstile: Edit 権限を付与してください。`;
      throw new Error(`${error.message}。${guidance}`);
    }
    throw error;
  }
}

async function turnstileWidget(api: CloudflareApi, hostname: string) {
  const { exact, named } = await findTurnstileWidget(api, hostname);
  const widget = exact
    ? await api(`challenges/widgets/${encodeURIComponent(exact.sitekey)}`, widgetSchema)
    : await ensureTurnstileWidget(api, hostname, named);
  if (!widget?.sitekey || !widget.secret || !widget.domains.includes(hostname))
    throw new Error("本番用 Turnstile のキーと許可ドメインを確認してください。");
  return widget;
}

async function findDatabase(api: CloudflareApi, name: string) {
  for (let page = 1; ; page++) {
    const databases = await api(
      `d1/database?name=${encodeURIComponent(name)}&per_page=100&page=${page}`,
      v.array(databaseSchema),
    );
    if (!databases) throw new Error(`D1 ${name} の検索に失敗しました。`);
    const db = databases.find((database) => database.name === name);
    if (db || databases.length < 100) return db;
  }
}

async function provisionDatabase(
  api: CloudflareApi,
  binding: DeploymentConfig["databases"][number],
) {
  const id = binding.id?.startsWith("00000000-") ? undefined : binding.id;
  let db = id ? await api(`d1/database/${encodeURIComponent(id)}`, databaseSchema) : undefined;
  if (!db && id)
    throw new Error(`設定済みの D1 ${id} が見つかりません。既存 DB の設定を確認してください。`);
  if (!id) db = await findDatabase(api, binding.name);
  if (!db) db = await api("d1/database", databaseSchema, { name: binding.name });
  if (!db?.uuid) throw new Error(`D1 ${binding.name} の ID を取得できませんでした。`);
  return db.uuid;
}

export async function deploy(root: string, settings = deploymentSettings(true)) {
  const accountId = process.env.CLOUDFLARE_ACCOUNT_ID;
  const token = process.env.CLOUDFLARE_API_TOKEN;
  if (!accountId || !token)
    throw new Error(
      ".env または Cloudflare Workers Builds に CLOUDFLARE_ACCOUNT_ID / CLOUDFLARE_API_TOKEN を設定してください。",
    );
  if (!existsSync(`${root}/node_modules`)) throw new Error("Run bun install first.");
  const api = cloudflareApi(accountId, token);
  const config = structuredClone(settings);
  const origin = productionOrigin(config.vars.APP_ORIGIN);
  const appOrigin = origin.origin;
  config.vars = { ...config.vars, APP_ORIGIN: appOrigin, RP_ID: origin.hostname };
  config.domains = [origin.hostname];
  const turnstileHost = new URL(turnstileOrigin(appOrigin)).hostname;
  const widget = await turnstileWidget(api, turnstileHost);
  config.vars.TURNSTILE_SITE_KEY = widget.sitekey;
  for (const binding of config.databases) {
    binding.id = await provisionDatabase(api, binding);
  }
  for (const binding of config.buckets) {
    if (!(await api(`r2/buckets/${encodeURIComponent(binding.name)}`, v.unknown())))
      await api("r2/buckets", v.unknown(), { name: binding.name });
  } // Vite と CSP 生成に同じ本番設定を渡し、ローカル用の設定は書き換えない。
  const configPath = `${root}/apps/web/cloudflare.deploy.json`;
  await Bun.write(configPath, `${JSON.stringify(config, null, 2)}\n`);
  async function run(...args: string[]) {
    const child = Bun.spawn([process.execPath, "run", ...args], {
      cwd: root,
      env: { ...process.env, VEYLO_DEPLOY_CONFIG: configPath },
      stdin: "ignore",
      stdout: "inherit",
      stderr: "inherit",
    });
    const status = await child.exited;
    if (status !== 0) throw new Error(`${args.join(" ")} failed (${status})`);
  }
  const secretDir = await mkdtemp(join(tmpdir(), "veylo-turnstile-"));
  const secretPath = join(secretDir, "secrets.json");
  try {
    await writeFile(secretPath, JSON.stringify({ TURNSTILE_SECRET_KEY: widget.secret }), {
      mode: 0o600,
    });
    await run("build", "--mode", "prod");
    await run("db:migrate:remote"); // 公開するコードと同時に秘密鍵を設定し、設定欠落による停止を避ける。
    await run("deploy:verification");
    await run(
      "cf",
      "deploy",
      "--secrets-file",
      secretPath,
      "--prebuilt",
      "--mode",
      "prod",
      "--no-provision",
    );
  } finally {
    await rm(secretDir, { recursive: true, force: true });
  }
  console.log(`Deployed: ${appOrigin}\n`);
}

if (import.meta.main) {
  try {
    await deploy(resolve(import.meta.dir, ".."));
  } catch (error) {
    const message =
      error instanceof v.ValiError
        ? "デプロイ設定または Cloudflare API 応答の形式が不正です。"
        : String(error instanceof Error ? error.message : error);
    console.error(message + "\n");
    process.exitCode = 1;
  }
}

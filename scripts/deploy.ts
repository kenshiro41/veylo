import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import * as v from "valibot";
import { deploymentConfigSchema } from "./deploy-config";
import { verifyProductionRelease } from "./release-gate";
const widgetSchema = v.object({
  name: v.string(),
  sitekey: v.string(),
  secret: v.optional(v.string()),
  domains: v.array(v.string()),
});
const databaseFieldsSchema = v.object({ uuid: v.optional(v.string()), name: v.optional(v.string()) });
const databaseSchema = v.pipe(
  v.custom<v.InferInput<typeof databaseFieldsSchema>>(
    (input) => input !== null && typeof input === "object" && !Array.isArray(input),
  ),
  databaseFieldsSchema,
);
type Config = {
  name: string;
  vars: { APP_ORIGIN: string; RP_ID: string; TURNSTILE_SITE_KEY?: string };
  d1_databases: { binding: string; database_name: string; database_id?: string }[];
  r2_buckets: { binding: string; bucket_name: string }[];
};
function cloudflareApi(accountId: string, token: string) {
  return async function api<TSchema extends v.GenericSchema>(
    path: string,
    schema: TSchema,
    body?: Record<string, unknown>,
  ): Promise<v.InferOutput<TSchema> | null> {
    const response = await fetch(
      `https://api.cloudflare.com/client/v4/accounts/${accountId}/${path}`,
      {
        method: body ? "POST" : "GET",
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
    if (!response.ok || !data.success)
      throw new Error(
        `Cloudflare ${path}: ${data.errors?.map((error) => error.message).join(", ") || response.status}`,
      );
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
async function findTurnstileWidget(api: CloudflareApi, hostname: string) {
  for (let page = 1; ; page++) {
    const widgets = await api(
      `challenges/widgets?per_page=100&page=${page}`,
      v.array(widgetSchema),
    );
    if (!widgets) throw new Error("Turnstile Widget の一覧取得に失敗しました。");
    const existing = widgets.find(
      (widget) => widget.name === "Veylo" && widget.domains.includes(hostname),
    );
    if (existing || widgets.length < 100) return existing;
  }
}
async function turnstileWidget(api: CloudflareApi, hostname: string) {
  const existing = await findTurnstileWidget(api, hostname);
  const widget = existing
    ? await api(`challenges/widgets/${encodeURIComponent(existing.sitekey)}`, widgetSchema)
    : await api("challenges/widgets", widgetSchema, {
        name: "Veylo",
        domains: [hostname],
        mode: "managed",
        clearance_level: "no_clearance",
      });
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
async function provisionDatabase(api: CloudflareApi, binding: Config["d1_databases"][number]) {
  const id = binding.database_id?.startsWith("00000000-") ? undefined : binding.database_id;
  let db = id ? await api(`d1/database/${encodeURIComponent(id)}`, databaseSchema) : undefined;
  if (!db && id)
    throw new Error(`設定済みの D1 ${id} が見つかりません。既存 DB の設定を確認してください。`);
  if (!id) db = await findDatabase(api, binding.database_name);
  if (!db) db = await api("d1/database", databaseSchema, { name: binding.database_name });
  if (!db?.uuid) throw new Error(`D1 ${binding.database_name} の ID を取得できませんでした。`);
  return db.uuid;
}
export async function deploy(root: string, verifyRelease = () => verifyProductionRelease(root)) {
  await verifyRelease();
  const accountId = process.env.CLOUDFLARE_ACCOUNT_ID;
  const token = process.env.CLOUDFLARE_API_TOKEN;
  if (!accountId || !token)
    throw new Error(
      "production environment に CLOUDFLARE_ACCOUNT_ID / CLOUDFLARE_API_TOKEN を設定してください。",
    );
  if (!existsSync(`${root}/node_modules`)) throw new Error("Run bun install first.");
  const api = cloudflareApi(accountId, token);
  const config = v.parse(
    deploymentConfigSchema,
    Bun.JSONC.parse(await Bun.file(`${root}/apps/web/wrangler.prod.jsonc`).text()),
  );
  const origin = productionOrigin(config.vars.APP_ORIGIN);
  const appOrigin = origin.origin;
  config.vars = { ...config.vars, APP_ORIGIN: appOrigin, RP_ID: origin.hostname };
  const widget = await turnstileWidget(api, origin.hostname);
  config.vars.TURNSTILE_SITE_KEY = widget.sitekey;
  for (const binding of config.d1_databases) {
    binding.database_id = await provisionDatabase(api, binding);
  }
  for (const binding of config.r2_buckets) {
    if (!(await api(`r2/buckets/${encodeURIComponent(binding.bucket_name)}`, v.unknown())))
      await api("r2/buckets", v.unknown(), { name: binding.bucket_name });
  } // Vite と CSP 生成に同じ本番設定を渡し、ローカル用の設定は書き換えない。
  const configPath = `${root}/apps/web/wrangler.deploy.jsonc`;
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
    await run("build");
    await verifyRelease();
    await run("db:migrate:remote"); // 公開するコードと同時に秘密鍵を設定し、設定欠落による停止を避ける。
    try {
      await verifyRelease();
      await run("cf", "deploy", "--secrets-file", secretPath);
    } catch (error) {
      console.error("DB migration completed; recover using the latest verified release.");
      throw error;
    }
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

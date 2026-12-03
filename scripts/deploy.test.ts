import * as v from "valibot";
import { deploymentConfigSchema } from "./deploy-config";
import { requireValue } from "../tests/fixtures/required";
import { jsonBody, requestPath } from "../tests/fixtures/http";
import { afterAll, afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deploy } from "./deploy";
import { requireProductionContext } from "./release-gate";

function deployVerified(directory: string) {
  return deploy(directory, () => Promise.resolve());
}
const commandSchema = v.object({
  task: v.string(),
  args: v.array(v.string()),
  config: deploymentConfigSchema,
});
const source = await Bun.file(new URL("../apps/web/wrangler.prod.jsonc", import.meta.url)).text();
const devSource = await Bun.file(new URL("../apps/web/wrangler.dev.jsonc", import.meta.url)).text();
const baseConfig = v.parse(deploymentConfigSchema, Bun.JSONC.parse(source));
const accountId = "a".repeat(32);
const dbId = "12345678-1234-4234-8234-123456789abc";
const widgetSearch = "GET challenges/widgets?per_page=100&page=1";
const databaseSearch = "GET d1/database?name=veylo-db&per_page=100&page=1";
const widget = {
  name: "Veylo",
  sitekey: "0x4production-sitekey",
  secret: "test-turnstile-secret",
  domains: ["veylo.ken41.com"],
};
const preconnect = globalThis.fetch.preconnect;
const fetchMock = spyOn(globalThis, "fetch");
const responses = new Map<string, { status?: number; result?: unknown }>();
let root: string;
let originalEnv: Record<string, string | undefined>;
beforeEach(async () => {
  originalEnv = Object.fromEntries(
    ["CLOUDFLARE_ACCOUNT_ID", "CLOUDFLARE_API_TOKEN", "APP_ORIGIN"].map((key) => [
      key,
      process.env[key],
    ]),
  );
  process.env.CLOUDFLARE_ACCOUNT_ID = accountId;
  process.env.CLOUDFLARE_API_TOKEN = "test-token";
  delete process.env.APP_ORIGIN;
  root = await mkdtemp(join(tmpdir(), "veylo-deploy-"));
  await mkdir(`${root}/apps/web`, { recursive: true });
  await mkdir(`${root}/node_modules`);
  await Bun.write(`${root}/apps/web/wrangler.prod.jsonc`, source);
  await Bun.write(`${root}/apps/web/wrangler.dev.jsonc`, devSource);
  await Bun.write(
    `${root}/package.json`,
    JSON.stringify({
      scripts: {
        build: "bun record.ts build",
        "db:migrate:remote": "bun record.ts migrate",
        cf: "bun record.ts cf",
      },
    }),
  );
  await Bun.write(
    `${root}/record.ts`,
    `
    import { appendFileSync } from "node:fs";
    const [task, ...args] = process.argv.slice(2);
    const config = await Bun.file(process.env.VEYLO_DEPLOY_CONFIG).json();
    if (task === "cf") {
      const secrets = await Bun.file(args[2]).json();
      if (secrets.TURNSTILE_SECRET_KEY !== "test-turnstile-secret") process.exit(2);
    }
    appendFileSync("commands.jsonl", JSON.stringify({ task, args, config }) + "\\n");
    if (await Bun.file("fail-task").text().catch(() => "") === task) process.exit(1);
  `,
  );
  responses.clear();
  responses.set(widgetSearch, { result: [widget] });
  responses.set(`GET challenges/widgets/${widget.sitekey}`, { result: widget });
  responses.set("POST challenges/widgets", { result: widget });
  responses.set(databaseSearch, { result: [{ name: "veylo-db", uuid: dbId }] });
  responses.set("POST d1/database", { result: { uuid: dbId } });
  responses.set("GET r2/buckets/veylo-files", { result: { name: "veylo-files" } });
  responses.set("POST r2/buckets", { result: { name: "veylo-files" } });
  fetchMock.mockReset();
  fetchMock.mockImplementation(
    Object.assign(
      async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
        const url = new URL(requestPath(input));
        const path = url.pathname.split(`/accounts/${accountId}/`)[1] + url.search;
        expect(init?.headers).toMatchObject({ Authorization: "Bearer test-token" });
        const key = `${init?.method} ${path}`;
        const response = responses.get(key);
        if (!response) throw new Error(`Unexpected request: ${key}`);
        const status = response.status ?? 200;
        return Response.json(
          {
            success: status < 400,
            result: response.result,
            errors: status >= 400 ? [{ message: "API request failed" }] : [],
          },
          { status },
        );
      },
      { preconnect },
    ),
  );
});
afterEach(async () => {
  for (const [key, value] of Object.entries(originalEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await rm(root, { recursive: true, force: true });
});
afterAll(() => fetchMock.mockRestore());
async function commands() {
  const content = await Bun.file(`${root}/commands.jsonl`)
    .text()
    .catch(() => "");
  return content
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => v.parse(commandSchema, JSON.parse(line)));
}
test("creates missing resources, then builds, migrates, and deploys without changing local config", async () => {
  responses.set(widgetSearch, { result: [] });
  responses.set(databaseSearch, { result: [] });
  responses.set("GET r2/buckets/veylo-files", { status: 404 });
  await deployVerified(root);
  const generated = v.parse(
    deploymentConfigSchema,
    await Bun.file(`${root}/apps/web/wrangler.deploy.jsonc`).json(),
  );
  expect(generated.vars).toEqual({
    APP_ORIGIN: "https://veylo.ken41.com",
    RP_ID: "veylo.ken41.com",
    TURNSTILE_SITE_KEY: widget.sitekey,
  });
  expect(generated.d1_databases[0]).toMatchObject({
    database_id: dbId,
    migrations_dir: "../../packages/db/migrations",
  });
  expect(await Bun.file(`${root}/apps/web/wrangler.prod.jsonc`).text()).toBe(source);
  expect(await Bun.file(`${root}/apps/web/wrangler.dev.jsonc`).text()).toBe(devSource);
  expect(generated.name).toBe("veylo");
  expect(generated.triggers).toEqual({ crons: ["0 * * * *"] });
  expect(generated.observability).toMatchObject({
    enabled: true,
    head_sampling_rate: 1,
    redact_query_string: true,
    logs: { enabled: true, head_sampling_rate: 1, invocation_logs: true },
    traces: { enabled: true, head_sampling_rate: 0.1 },
  });
  expect(generated.workers_dev).toBe(false);
  expect(generated.routes).toEqual([{ pattern: "veylo.ken41.com", custom_domain: true }]);
  expect(generated.r2_buckets[0].bucket_name).toBe("veylo-files");
  expect(JSON.stringify(generated)).not.toContain("test-token");
  expect(JSON.stringify(generated)).not.toContain(widget.secret);
  expect(
    fetchMock.mock.calls
      .filter(([, init]) => init?.method === "POST")
      .map(([, init]) => jsonBody(init)),
  ).toEqual([
    {
      name: "Veylo",
      domains: ["veylo.ken41.com"],
      mode: "managed",
      clearance_level: "no_clearance",
    },
    { name: "veylo-db" },
    { name: "veylo-files" },
  ]);
  expect((await commands()).map(({ task, args }): unknown => [task, args])).toEqual([
    ["build", []],
    ["migrate", []],
    ["cf", ["deploy", "--secrets-file", expect.any(String) as unknown]],
  ]);
  for (const command of await commands()) expect(command.config).toEqual(generated);
  const deployed = (await commands()).find(({ task }) => task === "cf");
  expect(await Bun.file(requireValue(deployed).args[2]).exists()).toBe(false);
});
test.each([undefined, "00000000-0000-0000-0000-000000000001"])(
  "repeated deploys resolve the existing database by name when the ID is %s",
  async (id) => {
    const config = structuredClone(baseConfig);
    config.d1_databases[0].database_id = id;
    await Bun.write(`${root}/apps/web/wrangler.prod.jsonc`, JSON.stringify(config));
    await deployVerified(root);
    await deployVerified(root);
    expect(fetchMock.mock.calls).toHaveLength(8);
    expect(fetchMock.mock.calls.every(([, init]) => init?.method === "GET")).toBe(true);
    const generated = v.parse(
      deploymentConfigSchema,
      await Bun.file(`${root}/apps/web/wrangler.deploy.jsonc`).json(),
    );
    expect(generated.d1_databases[0].database_id).toBe(dbId);
  },
);
test("resolves an existing Turnstile widget on a later search page", async () => {
  responses.set(widgetSearch, {
    result: Array.from({ length: 100 }, (_, index) => ({
      name: `Other-${index}`,
      sitekey: `0x4other-${index}`,
      domains: ["other.example.org"],
    })),
  });
  responses.set("GET challenges/widgets?per_page=100&page=2", {
    result: [widget],
  });
  await deployVerified(root);
  const generated = v.parse(
    deploymentConfigSchema,
    await Bun.file(`${root}/apps/web/wrangler.deploy.jsonc`).json(),
  );
  expect(generated.vars.TURNSTILE_SITE_KEY).toBe(widget.sitekey);
  expect(fetchMock.mock.calls).toHaveLength(5);
  expect(fetchMock.mock.calls.every(([, init]) => init?.method === "GET")).toBe(true);
});
test("resolves an exact database name on a later search page", async () => {
  responses.set(databaseSearch, {
    result: Array.from({ length: 100 }, (_, index) => ({
      name: `veylo-db-${index}`,
      uuid: `other-${index}`,
    })),
  });
  responses.set("GET d1/database?name=veylo-db&per_page=100&page=2", {
    result: [{ name: "veylo-db", uuid: dbId }],
  });
  await deployVerified(root);
  const generated = v.parse(
    deploymentConfigSchema,
    await Bun.file(`${root}/apps/web/wrangler.deploy.jsonc`).json(),
  );
  expect(generated.d1_databases[0].database_id).toBe(dbId);
  expect(fetchMock.mock.calls).toHaveLength(5);
  expect(fetchMock.mock.calls.every(([, init]) => init?.method === "GET")).toBe(true);
});
test("creates a database when the search only returns different names", async () => {
  responses.set(databaseSearch, { result: [{ name: "veylo-db-backup", uuid: "other-id" }] });
  await deployVerified(root);
  expect(
    fetchMock.mock.calls
      .filter(([, init]) => init?.method === "POST")
      .map(([, init]) => jsonBody(init)),
  ).toEqual([{ name: "veylo-db" }]);
  const generated = v.parse(
    deploymentConfigSchema,
    await Bun.file(`${root}/apps/web/wrangler.deploy.jsonc`).json(),
  );
  expect(generated.d1_databases[0].database_id).toBe(dbId);
});
test("repeated deploys reuse existing resources and respect a configured database ID", async () => {
  const config = structuredClone(baseConfig);
  config.d1_databases[0].database_id = dbId;
  await Bun.write(`${root}/apps/web/wrangler.prod.jsonc`, JSON.stringify(config));
  responses.set(`GET d1/database/${dbId}`, { result: { uuid: dbId } });
  await deployVerified(root);
  await deployVerified(root);
  expect(fetchMock.mock.calls).toHaveLength(8);
  expect(fetchMock.mock.calls.every(([, init]) => init?.method === "GET")).toBe(true);
  const generated = v.parse(
    deploymentConfigSchema,
    await Bun.file(`${root}/apps/web/wrangler.deploy.jsonc`).json(),
  );
  expect(generated.vars).toEqual({ ...config.vars, TURNSTILE_SITE_KEY: widget.sitekey });
});
test("production settings are used even if the shell contains a development origin", async () => {
  process.env.APP_ORIGIN = "http://localhost:4317";
  await deployVerified(root);
  const generated = v.parse(
    deploymentConfigSchema,
    await Bun.file(`${root}/apps/web/wrangler.deploy.jsonc`).json(),
  );
  expect(generated.vars).toEqual({
    APP_ORIGIN: "https://veylo.ken41.com",
    RP_ID: "veylo.ken41.com",
    TURNSTILE_SITE_KEY: widget.sitekey,
  });
  expect(fetchMock.mock.calls).toHaveLength(4);
}); // Bun types rejects matchers as void; Promise.resolve still awaits their runtime promise.
test("Turnstile permission errors or missing secrets stop before build and deployment", async () => {
  responses.set(widgetSearch, { status: 403 });
  await Promise.resolve(expect(deployVerified(root)).rejects.toThrow("API request failed"));
  expect(await commands()).toEqual([]);
  responses.set(widgetSearch, { status: 404 });
  await Promise.resolve(expect(deployVerified(root)).rejects.toThrow("Turnstile Widget"));
  expect(fetchMock.mock.calls.some(([, init]) => init?.method === "POST")).toBe(false);
  expect(await commands()).toEqual([]);
  responses.set(widgetSearch, { result: [widget] });
  responses.set(`GET challenges/widgets/${widget.sitekey}`, { result: { ...widget, secret: "" } });
  await Promise.resolve(expect(deployVerified(root)).rejects.toThrow("Turnstile"));
  expect(await commands()).toEqual([]);
});
test.each([
  "http://vault.my-domain.org",
  "https://localhost",
  "https://127.0.0.1",
  "https://[::1]",
  "https://vault.example.com",
  "https://vault.my-domain.org/",
  "https://vault.my-domain.org/path",
  "https://user:password@vault.my-domain.org",
  "https://vault.my-domain.org?query=1",
])("rejects invalid production origin %s before creating resources", async (value) => {
  const config = structuredClone(baseConfig);
  config.vars.APP_ORIGIN = value;
  await Bun.write(`${root}/apps/web/wrangler.prod.jsonc`, JSON.stringify(config));
  await Promise.resolve(expect(deployVerified(root)).rejects.toThrow("APP_ORIGIN"));
  expect(fetchMock).not.toHaveBeenCalled();
});
test("missing credentials stop before any API calls or child commands", async () => {
  delete process.env.CLOUDFLARE_API_TOKEN;
  await Promise.resolve(expect(deployVerified(root)).rejects.toThrow("CLOUDFLARE_API_TOKEN"));
  expect(fetchMock).not.toHaveBeenCalled();
  expect(await commands()).toEqual([]);
});
test.each([403, 404, 500])(
  "a database search returning %s stops without creating a replacement database",
  async (status) => {
    responses.set(databaseSearch, { status });
    await Promise.resolve(
      expect(deployVerified(root)).rejects.toThrow(status === 404 ? "検索" : "API request failed"),
    );
    expect(fetchMock.mock.calls.some(([, init]) => init?.method === "POST")).toBe(false);
    expect(await commands()).toEqual([]);
  },
);
test("a database search result without a UUID stops without creating a replacement database", async () => {
  responses.set(databaseSearch, { result: [{ name: "veylo-db" }] });
  await Promise.resolve(expect(deployVerified(root)).rejects.toThrow("ID を取得"));
  expect(fetchMock.mock.calls.some(([, init]) => init?.method === "POST")).toBe(false);
  expect(await commands()).toEqual([]);
});
test("an unavailable configured database ID never falls back to a new empty database", async () => {
  const config = structuredClone(baseConfig);
  config.d1_databases[0].database_id = dbId;
  await Bun.write(`${root}/apps/web/wrangler.prod.jsonc`, JSON.stringify(config));
  responses.set(`GET d1/database/${dbId}`, { status: 404 });
  await Promise.resolve(expect(deployVerified(root)).rejects.toThrow("既存 DB"));
  expect(fetchMock.mock.calls.some(([, init]) => init?.method === "POST")).toBe(false);
  expect(await commands()).toEqual([]);
});
test.each(["build", "migrate"])("a failed %s stops before Worker deployment", async (task) => {
  await Bun.write(`${root}/fail-task`, task);
  await Promise.resolve(expect(deployVerified(root)).rejects.toThrow("failed (1)"));
  expect((await commands()).map(({ task: candidateTask }) => candidateTask)).toEqual(
    task === "build" ? ["build"] : ["build", "migrate"],
  );
  expect(await Bun.file(`${root}/apps/web/wrangler.prod.jsonc`).text()).toBe(source);
  expect(await Bun.file(`${root}/apps/web/wrangler.dev.jsonc`).text()).toBe(devSource);
});

test("preserves unknown Wrangler fields and rejects invalid required configuration", () => {
  const input = {
    name: "test",
    vars: { APP_ORIGIN: "https://test.invalid", RP_ID: "test.invalid", CUSTOM: "value" },
    d1_databases: [{ binding: "DB", database_name: "test", migrations_dir: "migrations" }],
    r2_buckets: [{ binding: "FILES", bucket_name: "test", jurisdiction: "eu" }],
    workers_dev: false,
  };
  expect(v.parse(deploymentConfigSchema, input)).toEqual(input);
  expect(
    v.safeParse(deploymentConfigSchema, { ...input, vars: { RP_ID: "test.invalid" } }).success,
  ).toBe(false);
  expect(
    v.safeParse(deploymentConfigSchema, {
      ...input,
      d1_databases: [{ binding: "DB", database_name: "test", database_id: null }],
    }).success,
  ).toBe(false);
});

test("drops unsafe unknown Wrangler fields without changing ordinary settings", () => {
  const input = {
    ...baseConfig,
    constructor: "custom",
    vars: { ...baseConfig.vars, prototype: "custom" },
  };
  Object.defineProperty(input, "__proto__", { value: { polluted: true }, enumerable: true });
  const output = v.parse(deploymentConfigSchema, input);
  expect(output).toEqual(baseConfig);
  expect(Object.getPrototypeOf(output)).toBe(Object.prototype);
  expect(Object.hasOwn(output, "__proto__")).toBe(false);
});

test("release verification blocks provisioning and rechecks before migration", async () => {
  const denied = () => Promise.reject(new Error("Release evidence rejected"));
  await Promise.resolve(expect(deploy(root, denied)).rejects.toThrow("Release evidence rejected"));
  expect(fetchMock).not.toHaveBeenCalled();
  expect(await commands()).toEqual([]);

  let checks = 0;
  const verify = () => {
    checks++;
    return checks === 1 ? Promise.resolve() : denied();
  };
  await Promise.resolve(expect(deploy(root, verify)).rejects.toThrow("Release evidence rejected"));
  expect(checks).toBe(2);
  expect((await commands()).map(({ task }) => task)).toEqual(["build"]);
});

test("a stale release after migration cannot deploy the Worker", async () => {
  let checks = 0;
  const verify = () => {
    checks++;
    return checks < 3 ? Promise.resolve() : Promise.reject(new Error("Release is not current main"));
  };
  await Promise.resolve(expect(deploy(root, verify)).rejects.toThrow("Release is not current main"));
  expect(checks).toBe(3);
  expect((await commands()).map(({ task }) => task)).toEqual(["build", "migrate"]);
});

test("production deployment requires the dedicated main workflow and cutover", () => {
  const commit = "a".repeat(40);
  const context = {
    GITHUB_ACTIONS: "true",
    GITHUB_REPOSITORY: "kenshiro41/veylo",
    GITHUB_EVENT_NAME: "workflow_dispatch",
    GITHUB_REF: "refs/heads/main",
    GITHUB_WORKFLOW_REF: "kenshiro41/veylo/.github/workflows/deploy-production.yml@refs/heads/main",
    GITHUB_SHA: commit,
    VEYLO_PRODUCTION_CUTOVER: "true",
  };
  expect(() => requireProductionContext(context, commit)).not.toThrow();
  for (const key of Object.keys(context)) {
    expect(() => requireProductionContext({ ...context, [key]: "" }, commit)).toThrow();
  }
  expect(() => requireProductionContext(context, "b".repeat(40))).toThrow();
});

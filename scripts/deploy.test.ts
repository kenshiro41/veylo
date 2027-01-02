import { afterAll, afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as v from "valibot";
import { deploymentSettings } from "../apps/web/deployment-settings.ts";
import { jsonBody, requestPath } from "../tests/fixtures/http";
import { requireValue } from "../tests/fixtures/required";
import { deploy } from "./deploy";
import { deploymentConfigSchema } from "./deploy-config";

const commandSchema = v.object({
  task: v.string(),
  args: v.array(v.string()),
  config: deploymentConfigSchema,
});
const baseConfig = deploymentSettings(true);
const accountId = "a".repeat(32);
const dbId = "12345678-1234-4234-8234-123456789abc";
const widgetSearch = "GET challenges/widgets?per_page=100&page=1";
const databaseSearch = "GET d1/database?name=veylo-db&per_page=100&page=1";
const widget = {
  name: "Veylo",
  sitekey: "0x4production-sitekey",
  secret: "test-turnstile-secret",
  domains: ["verify-veylo.ken41.com"],
};
const preconnect = globalThis.fetch.preconnect;
const fetchMock = spyOn(globalThis, "fetch");
const responses = new Map<string, { status?: number; result?: unknown; error?: string }>();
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
  await Bun.write(
    `${root}/package.json`,
    JSON.stringify({
      scripts: {
        build: "bun record.ts build",
        "db:migrate:remote": "bun record.ts migrate",
        "deploy:verification": "bun record.ts verification",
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
            errors: status >= 400 ? [{ message: response.error ?? "API request failed" }] : [],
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
  await deploy(root);
  const generated = v.parse(
    deploymentConfigSchema,
    await Bun.file(`${root}/apps/web/cloudflare.deploy.json`).json(),
  );
  expect(generated.vars).toEqual({
    APP_ORIGIN: "https://veylo.ken41.com",
    RP_ID: "veylo.ken41.com",
    WORKSPACE_KEY_DISTRIBUTION: "review",
    RECOVERY_MANAGEMENT: "review",
    TURNSTILE_SITE_KEY: widget.sitekey,
  });
  expect(generated.databases[0]).toMatchObject({
    binding: "DB",
    name: "veylo-db",
    id: dbId,
  });
  expect(generated.name).toBe("veylo");
  expect(generated.cron).toBe("0 * * * *");
  expect(generated.observability).toMatchObject({
    enabled: true,
    headSamplingRate: 1,
    redactQueryString: true,
    logs: { enabled: true, headSamplingRate: 1, invocationLogs: true },
    traces: { enabled: true, headSamplingRate: 0.1 },
  });
  expect(generated.workersDev).toBe(false);
  expect(generated.domains).toEqual(["veylo.ken41.com"]);
  expect(generated.buckets[0].name).toBe("veylo-files");
  expect(JSON.stringify(generated)).not.toContain("test-token");
  expect(JSON.stringify(generated)).not.toContain(widget.secret);
  expect(
    fetchMock.mock.calls
      .filter(([, init]) => init?.method === "POST")
      .map(([, init]) => jsonBody(init)),
  ).toEqual([
    {
      name: "Veylo",
      domains: ["verify-veylo.ken41.com"],
      mode: "managed",
      clearance_level: "no_clearance",
    },
    { name: "veylo-db" },
    { name: "veylo-files" },
  ]);
  expect((await commands()).map(({ task, args }): unknown => [task, args])).toEqual([
    ["build", ["--mode", "prod"]],
    ["migrate", []],
    [
      "cf",
      [
        "deploy",
        "--secrets-file",
        expect.any(String) as unknown,
        "--prebuilt",
        "--mode",
        "prod",
        "--no-provision",
      ],
    ],
  ]);
  for (const command of await commands()) expect(command.config).toEqual(generated);
  const deployed = (await commands()).find(({ task }) => task === "cf");
  expect(await Bun.file(requireValue(deployed).args[2]).exists()).toBe(false);
});

test("adds the Turnstile verification hostname to an existing Veylo widget via PUT", async () => {
  const updatedDomains = ["veylo.ken41.com", "verify-veylo.ken41.com"];
  responses.set(widgetSearch, {
    result: [
      {
        name: "Veylo",
        sitekey: widget.sitekey,
        domains: ["veylo.ken41.com"],
        mode: "managed",
        clearance_level: "no_clearance",
      },
    ],
  });
  responses.set(`PUT challenges/widgets/${widget.sitekey}`, {
    result: {
      name: "Veylo",
      sitekey: widget.sitekey,
      domains: updatedDomains,
      mode: "managed",
      clearance_level: "no_clearance",
    },
  });
  responses.set(`GET challenges/widgets/${widget.sitekey}`, {
    result: { ...widget, domains: updatedDomains },
  });
  await deploy(root);
  expect(fetchMock.mock.calls.some(([, init]) => init?.method === "POST")).toBe(false);
  expect(
    fetchMock.mock.calls
      .filter(([, init]) => init?.method === "PUT")
      .map(([, init]) => jsonBody(init)),
  ).toEqual([
    {
      name: "Veylo",
      domains: updatedDomains,
      mode: "managed",
      clearance_level: "no_clearance",
    },
  ]);
  const generated = v.parse(
    deploymentConfigSchema,
    await Bun.file(`${root}/apps/web/cloudflare.deploy.json`).json(),
  );
  expect(generated.vars.TURNSTILE_SITE_KEY).toBe(widget.sitekey);
});

test("reports actionable guidance when Turnstile widget update or creation lacks permission", async () => {
  responses.set(widgetSearch, {
    result: [{ name: "Veylo", sitekey: widget.sitekey, domains: ["veylo.ken41.com"] }],
  });
  responses.set(`PUT challenges/widgets/${widget.sitekey}`, {
    status: 401,
    error: "Authentication error",
  });
  await Promise.resolve(expect(deploy(root)).rejects.toThrow("verify-veylo.ken41.com"));
  await Promise.resolve(expect(deploy(root)).rejects.toThrow("Turnstile: Edit"));
  expect(await commands()).toEqual([]);

  responses.set(widgetSearch, { result: [] });
  responses.set("POST challenges/widgets", { status: 403, error: "Authentication error" });
  await Promise.resolve(expect(deploy(root)).rejects.toThrow("verify-veylo.ken41.com"));
  await Promise.resolve(expect(deploy(root)).rejects.toThrow("Turnstile: Edit"));
  expect(await commands()).toEqual([]);
});

test.each([undefined, "00000000-0000-0000-0000-000000000001"])(
  "repeated deploys resolve the existing database by name when the ID is %s",
  async (id) => {
    const config = structuredClone(baseConfig);
    config.databases[0].id = id;
    await deploy(root, config);
    await deploy(root, config);
    expect(fetchMock.mock.calls).toHaveLength(8);
    expect(fetchMock.mock.calls.every(([, init]) => init?.method === "GET")).toBe(true);
    const generated = v.parse(
      deploymentConfigSchema,
      await Bun.file(`${root}/apps/web/cloudflare.deploy.json`).json(),
    );
    expect(generated.databases[0].id).toBe(dbId);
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
  await deploy(root);
  const generated = v.parse(
    deploymentConfigSchema,
    await Bun.file(`${root}/apps/web/cloudflare.deploy.json`).json(),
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
  await deploy(root);
  const generated = v.parse(
    deploymentConfigSchema,
    await Bun.file(`${root}/apps/web/cloudflare.deploy.json`).json(),
  );
  expect(generated.databases[0].id).toBe(dbId);
  expect(fetchMock.mock.calls).toHaveLength(5);
  expect(fetchMock.mock.calls.every(([, init]) => init?.method === "GET")).toBe(true);
});

test("creates a database when the search only returns different names", async () => {
  responses.set(databaseSearch, { result: [{ name: "veylo-db-backup", uuid: "other-id" }] });
  await deploy(root);
  expect(
    fetchMock.mock.calls
      .filter(([, init]) => init?.method === "POST")
      .map(([, init]) => jsonBody(init)),
  ).toEqual([{ name: "veylo-db" }]);
  const generated = v.parse(
    deploymentConfigSchema,
    await Bun.file(`${root}/apps/web/cloudflare.deploy.json`).json(),
  );
  expect(generated.databases[0].id).toBe(dbId);
});

test("repeated deploys reuse existing resources and respect a configured database ID", async () => {
  const config = structuredClone(baseConfig);
  config.databases[0].id = dbId;
  responses.set(`GET d1/database/${dbId}`, { result: { uuid: dbId } });
  await deploy(root, config);
  await deploy(root, config);
  expect(fetchMock.mock.calls).toHaveLength(8);
  expect(fetchMock.mock.calls.every(([, init]) => init?.method === "GET")).toBe(true);
  const generated = v.parse(
    deploymentConfigSchema,
    await Bun.file(`${root}/apps/web/cloudflare.deploy.json`).json(),
  );
  expect(generated.vars).toEqual({ ...config.vars, TURNSTILE_SITE_KEY: widget.sitekey });
});

test("production settings are used even if the shell contains a development origin", async () => {
  process.env.APP_ORIGIN = "http://localhost:4317";
  await deploy(root);
  const generated = v.parse(
    deploymentConfigSchema,
    await Bun.file(`${root}/apps/web/cloudflare.deploy.json`).json(),
  );
  expect(generated.vars).toEqual({
    APP_ORIGIN: "https://veylo.ken41.com",
    RP_ID: "veylo.ken41.com",
    WORKSPACE_KEY_DISTRIBUTION: "review",
    RECOVERY_MANAGEMENT: "review",
    TURNSTILE_SITE_KEY: widget.sitekey,
  });
  expect(fetchMock.mock.calls).toHaveLength(4);
});

test("Turnstile permission errors or missing secrets stop before build and deployment", async () => {
  responses.set(widgetSearch, { status: 403 });
  await Promise.resolve(expect(deploy(root)).rejects.toThrow("API request failed"));
  expect(await commands()).toEqual([]);
  responses.set(widgetSearch, { status: 404 });
  await Promise.resolve(expect(deploy(root)).rejects.toThrow("Turnstile Widget"));
  expect(fetchMock.mock.calls.some(([, init]) => init?.method === "POST")).toBe(false);
  expect(await commands()).toEqual([]);
  responses.set(widgetSearch, { result: [widget] });
  responses.set(`GET challenges/widgets/${widget.sitekey}`, { result: { ...widget, secret: "" } });
  await Promise.resolve(expect(deploy(root)).rejects.toThrow("Turnstile"));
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
  await Promise.resolve(expect(deploy(root, config)).rejects.toThrow("APP_ORIGIN"));
  expect(fetchMock).not.toHaveBeenCalled();
});

test("missing credentials stop before any API calls or child commands", async () => {
  delete process.env.CLOUDFLARE_API_TOKEN;
  await Promise.resolve(expect(deploy(root)).rejects.toThrow("CLOUDFLARE_API_TOKEN"));
  expect(fetchMock).not.toHaveBeenCalled();
  expect(await commands()).toEqual([]);
});

test.each([403, 404, 500])(
  "a database search returning %s stops without creating a replacement database",
  async (status) => {
    responses.set(databaseSearch, { status });
    await Promise.resolve(
      expect(deploy(root)).rejects.toThrow(status === 404 ? "検索" : "API request failed"),
    );
    expect(fetchMock.mock.calls.some(([, init]) => init?.method === "POST")).toBe(false);
    expect(await commands()).toEqual([]);
  },
);

test("a database search result without a UUID stops without creating a replacement database", async () => {
  responses.set(databaseSearch, { result: [{ name: "veylo-db" }] });
  await Promise.resolve(expect(deploy(root)).rejects.toThrow("ID を取得"));
  expect(fetchMock.mock.calls.some(([, init]) => init?.method === "POST")).toBe(false);
  expect(await commands()).toEqual([]);
});

test("an unavailable configured database ID never falls back to a new empty database", async () => {
  const config = structuredClone(baseConfig);
  config.databases[0].id = dbId;
  responses.set(`GET d1/database/${dbId}`, { status: 404 });
  await Promise.resolve(expect(deploy(root, config)).rejects.toThrow("既存 DB"));
  expect(fetchMock.mock.calls.some(([, init]) => init?.method === "POST")).toBe(false);
  expect(await commands()).toEqual([]);
});

const deploymentSteps = ["build", "migrate"];
test.each(deploymentSteps)("a failed %s stops before vault deployment", async (task) => {
  await Bun.write(`${root}/fail-task`, task);
  await Promise.resolve(expect(deploy(root)).rejects.toThrow("failed (1)"));
  expect((await commands()).map(({ task: candidateTask }) => candidateTask)).toEqual(
    deploymentSteps.slice(0, deploymentSteps.indexOf(task) + 1),
  );
});

test("validates deployment configuration schema", () => {
  expect(v.parse(deploymentConfigSchema, baseConfig)).toEqual(baseConfig);
  expect(() => v.parse(deploymentConfigSchema, { ...baseConfig, name: 123 })).toThrow();
});

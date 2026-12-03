import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { type ApiRequest, parseWatchPaths, syncWatchPaths } from "./sync-cloudflare-build-watch.ts";

const paths = parseWatchPaths(
  JSON.parse(readFileSync(new URL("../cloudflare-build-watch.json", import.meta.url), "utf8")),
);
const target = {
  accountId: "a".repeat(32),
  workerTag: "b".repeat(32),
  repositoryId: "12345",
  token: "test-only-token",
};
const configuration = {
  script_tag: target.workerTag,
  git_repository: {
    provider_type: "github",
    provider_account_name: "kenshiro41",
    repo_name: "veylo",
    repo_id: target.repositoryId,
    branch: "main",
  },
  production_settings: {
    path_includes: ["*"],
    path_excludes: [],
    build_command: "bun run build",
    deploy_command: "bun run deploy",
    root_directory: "/",
    environment_variables: { EXAMPLE: { is_secret: true, value: null } },
  },
  previews_enabled: false,
  previews_base_config: {
    path_includes: ["*"],
    path_excludes: [],
  },
};
const envelope = (result: unknown) => Response.json({ success: true, result });
const current = () => envelope(configuration);
const updated = {
  ...configuration,
  production_settings: { ...configuration.production_settings, ...paths },
};

function mockApi(...responses: Response[]) {
  const calls: { url: string; method: string; body: unknown }[] = [];
  const request: ApiRequest = async (url, init) => {
    const headers = new Headers(init.headers);
    assert.equal(headers.get("Authorization"), `Bearer ${target.token}`);
    assert.equal(init.redirect, "error");
    calls.push({
      url,
      method: init.method ?? "GET",
      body: typeof init.body === "string" ? JSON.parse(init.body) : undefined,
    });
    const response = responses.shift();
    assert.ok(response, "unexpected API request");
    return response;
  };
  return { request, calls };
}

await test("only updates production watch paths and verifies the Worker again", async () => {
  const api = mockApi(current(), envelope(updated), envelope(updated));
  assert.equal(await syncWatchPaths(paths, target, api.request), "updated");
  const url = `https://api.cloudflare.com/client/v4/accounts/${target.accountId}/builds/workers/${target.workerTag}`;
  assert.deepEqual(api.calls, [
    { url, method: "GET", body: undefined },
    { url, method: "PATCH", body: { production_settings: paths } },
    { url, method: "GET", body: undefined },
  ]);
});

await test("identical production paths in a different order require no update", async () => {
  const api = mockApi(
    envelope({
      ...configuration,
      production_settings: {
        ...configuration.production_settings,
        path_includes: paths.path_includes.toReversed(),
        path_excludes: paths.path_excludes.toReversed(),
      },
    }),
  );
  assert.equal(await syncWatchPaths(paths, target, api.request), "unchanged");
  assert.equal(api.calls.length, 1);
});

await test("invalid configuration or missing credentials fails before accessing the API", async () => {
  const api = mockApi();
  for (const invalid of [
    { ...paths, branch_includes: ["main"] },
    { ...paths, path_includes: [] },
    { ...paths, path_excludes: ["x", "x"] },
  ]) {
    await assert.rejects(syncWatchPaths(invalid, target, api.request), /Invalid build watch/);
  }
  await assert.rejects(
    syncWatchPaths(paths, { ...target, token: "" }, api.request),
    /no sync performed/,
  );
  assert.equal(api.calls.length, 0);
});

await test("refuses missing, unrelated or malformed production configurations", async () => {
  for (const result of [
    null,
    [configuration],
    { ...configuration, script_tag: "other" },
    { ...configuration, git_repository: null },
    { ...configuration, git_repository: { ...configuration.git_repository, branch: "dev" } },
    { ...configuration, git_repository: { ...configuration.git_repository, repo_id: "999" } },
    { ...configuration, git_repository: { ...configuration.git_repository, repo_name: "other" } },
    {
      ...configuration,
      git_repository: { ...configuration.git_repository, provider_account_name: "other" },
    },
    {
      ...configuration,
      git_repository: { ...configuration.git_repository, provider_type: "gitlab" },
    },
    { ...configuration, production_settings: null },
    { ...configuration, production_settings: { path_includes: null, path_excludes: [] } },
  ]) {
    const api = mockApi(envelope(result));
    await assert.rejects(syncWatchPaths(paths, target, api.request));
    assert.deepEqual(
      api.calls.map((call) => call.method),
      ["GET"],
    );
  }
});

await test("HTTP, API and malformed response failures do not leak response bodies", async () => {
  for (const failure of [
    () => new Response(target.token, { status: 403 }),
    () => Response.json({ success: false, errors: [{ message: target.token }] }),
    () => new Response(target.token),
  ]) {
    for (const prior of [[], [current()], [current(), envelope(updated)]]) {
      const api = mockApi(...prior, failure());
      await assert.rejects(syncWatchPaths(paths, target, api.request), (error: Error) => {
        assert.ok(!error.message.includes(target.token));
        return true;
      });
      assert.equal(api.calls.length, prior.length + 1);
    }
  }
});

await test("fails when the API does not persist production paths or changes target identity", async () => {
  for (const after of [
    configuration,
    { ...updated, production_settings: { ...updated.production_settings, path_excludes: [] } },
    { ...updated, git_repository: { ...updated.git_repository, branch: "dev" } },
  ]) {
    const api = mockApi(current(), envelope(updated), envelope(after));
    await assert.rejects(syncWatchPaths(paths, target, api.request));
    assert.equal(api.calls.length, 3);
  }
});

await test("rejects an invalid update response before accepting the result", async () => {
  const api = mockApi(current(), envelope({ ...updated, script_tag: "other" }));
  await assert.rejects(syncWatchPaths(paths, target, api.request), /expected production/);
  assert.equal(api.calls.length, 2);
});

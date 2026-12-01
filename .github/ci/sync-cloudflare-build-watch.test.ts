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
  triggerUuid: "11111111-2222-4333-8444-555555555555",
  repositoryId: "12345",
  token: "test-only-token",
};
const trigger = {
  trigger_uuid: target.triggerUuid,
  external_script_id: target.workerTag,
  branch_includes: ["main"],
  branch_excludes: [],
  path_includes: ["*"],
  path_excludes: [],
  repo_connection: {
    provider_type: "github",
    provider_account_name: "kenshiro41",
    repo_name: "veylo",
    repo_id: target.repositoryId,
  },
};
const envelope = (result: unknown) => Response.json({ success: true, result });
const list = (item: unknown = trigger) => envelope([item]);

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

await test("only updates watch paths and verifies the production trigger again", async () => {
  const api = mockApi(list(), envelope({ ...trigger, ...paths }), list({ ...trigger, ...paths }));
  assert.equal(await syncWatchPaths(paths, target, api.request), "updated");
  const base = `https://api.cloudflare.com/client/v4/accounts/${target.accountId}/builds`;
  const url = `${base}/workers/${target.workerTag}/triggers`;
  assert.deepEqual(api.calls, [
    { url, method: "GET", body: undefined },
    { url: `${base}/triggers/${target.triggerUuid}`, method: "PATCH", body: paths },
    { url, method: "GET", body: undefined },
  ]);
});

await test("identical paths in a different order require no update", async () => {
  const api = mockApi(
    list({
      ...trigger,
      path_includes: paths.path_includes.toReversed(),
      path_excludes: paths.path_excludes.toReversed(),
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

await test("refuses missing, ambiguous, unrelated or non-production triggers", async () => {
  for (const result of [
    [],
    [trigger, trigger],
    [{ ...trigger, trigger_uuid: "other" }],
    [{ ...trigger, external_script_id: "other" }],
    [{ ...trigger, branch_includes: ["*"] }],
    [{ ...trigger, branch_excludes: ["main"] }],
    [{ ...trigger, deleted_on: "2026-01-01" }],
    [{ ...trigger, repo_connection: { ...trigger.repo_connection, repo_id: "999" } }],
    [{ ...trigger, repo_connection: { ...trigger.repo_connection, repo_name: "other" } }],
    [
      {
        ...trigger,
        repo_connection: { ...trigger.repo_connection, provider_account_name: "other" },
      },
    ],
    [{ ...trigger, path_includes: null }],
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
    for (const prior of [[], [list()], [list(), envelope(trigger)]]) {
      const api = mockApi(...prior, failure());
      await assert.rejects(syncWatchPaths(paths, target, api.request), (error: Error) => {
        assert.ok(!error.message.includes(target.token));
        return true;
      });
      assert.equal(api.calls.length, prior.length + 1);
    }
  }
});

await test("fails when the API does not persist the exact paths or changes target identity", async () => {
  for (const after of [
    trigger,
    { ...trigger, ...paths, path_excludes: [] },
    { ...trigger, ...paths, branch_includes: ["dev"] },
  ]) {
    const api = mockApi(list(), envelope(trigger), list(after));
    await assert.rejects(syncWatchPaths(paths, target, api.request));
    assert.equal(api.calls.length, 3);
  }
});

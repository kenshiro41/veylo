import * as v from "valibot";
import { afterEach, beforeAll, beforeEach, vi } from "vite-plus/test";
import { db, lockVault, openVault, useVault } from "@/application/vault.client";
import { setup } from "../packages/crypto/src/index";
import { type SyncEvent, eventSchema, pullSchema } from "../packages/shared/src/index";
import { jsonBody, requestPath } from "./fixtures/http";
export const password = "vault behavior test master password";
export let initial: Awaited<ReturnType<typeof setup>>;
const beforeAllFixture1 = async () => {
  initial = await setup(password);
};
const beforeEachFixture2 = async () => {
  await db.open();
  useVault.setState({ ...useVault.getInitialState(), phase: "setup" }, true);
  await db.meta.put({ key: "bundle", value: initial.bundle });
  await openVault(initial.recoveryKey, true);
};
const afterEachFixture3 = async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  try {
    await lockVault();
  } finally {
    await db.delete();
    useVault.setState(useVault.getInitialState(), true);
  }
};
export function mockApi(
  handler: (path: string, body: Record<string, unknown> | undefined, method: string) => unknown,
) {
  const events: SyncEvent[] = [];
  const responseData = async (input: string, init?: RequestInit) => {
    const path = input;
    const method = init?.method ?? "GET";
    const data =
      input === "/api/workspaces" && method === "GET"
        ? ((await db.meta.get("workspaces"))?.value ?? [])
        : await handler(path, init?.body ? jsonBody(init) : undefined, method);
    return data;
  };
  const pullResponse = (path: string, data: unknown) => {
    if (
      path.startsWith("/api/sync?") &&
      events.length &&
      !v.parse(pullSchema, data).events.length
    ) {
      const query = new URL(path, location.origin).searchParams;
      const cursor = Number(query.get("cursor"));
      const vaultId = query.get("workspace") ?? initial.bundle.vaults[0].id;
      const page = events.filter((e) => e.cursor > cursor && e.item.vaultId === vaultId);
      return Response.json({ events: page, cursor: page.at(-1)?.cursor ?? cursor, more: false });
    }
  };
  const fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const path = requestPath(input);
    const data = await responseData(path, init);
    const pulled = pullResponse(path, data);
    if (pulled) return pulled;
    if (path === "/api/sync" && init?.method === "POST") {
      const event = { ...v.parse(eventSchema, data), cursor: events.length + 1 };
      events.push(event);
      return Response.json(event);
    }
    return Response.json(data);
  });
  vi.stubGlobal("fetch", fetch);
  return fetch;
}
export function registerFixtureHooks() {
  beforeAll(beforeAllFixture1);
  beforeEach(beforeEachFixture2);
  afterEach(afterEachFixture3);
}

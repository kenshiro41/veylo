import * as v from "valibot";
import { expect, it } from "vite-plus/test";
import {
  ensurePersonalWorkspace,
  reconcileWorkspaces,
} from "@/application/workspaces/workspace-list.client";
import { keyBundleSchema, type Workspace } from "@veylo/shared";
import legacy from "../../../../../tests/fixtures/legacy-backup.json";

const bundle = v.parse(keyBundleSchema, legacy.bundle);
const personal = bundle.vaults[0];
const local: Workspace = { id: personal.id, ownerId: bundle.id, metadata: null };
const shared: Workspace = {
  id: "shared",
  ownerId: "owner",
  keyVersion: 2,
  metadata: null,
  access: { vaultId: "shared", keyVersion: 2, wrappedKey: personal.master },
};

it("rejects a rollback including a missing version", () => {
  const older = { ...shared, keyVersion: 1 };
  const missing = { ...shared, keyVersion: undefined };
  const newer = { ...shared, keyVersion: 3 };
  expect(() => reconcileWorkspaces([older], [shared])).toThrow("巻き戻し");
  expect(() => reconcileWorkspaces([missing], [shared])).toThrow("巻き戻し");
  expect(reconcileWorkspaces([newer], [shared])).toStrictEqual([newer]);
});

it("retains removed shared workspaces as revoked without duplicating active entries", () => {
  const revoked = { ...shared, revoked: true };
  expect(reconcileWorkspaces([local], [local, shared])).toStrictEqual([local, revoked]);
  expect(reconcileWorkspaces([shared], [local, shared])).toStrictEqual([shared]);
  expect(shared.revoked).toBeUndefined();
});

it("inserts the personal workspace only when missing", () => {
  const list = [shared];
  expect(ensurePersonalWorkspace(bundle, list)).toStrictEqual(personal);
  expect(list).toStrictEqual([local, shared]);
  ensurePersonalWorkspace(bundle, list);
  expect(list).toStrictEqual([local, shared]);
});

it("rejects unowned or unexpected personal workspace identities", () => {
  const wrongOwner = { ...local, ownerId: "other" };
  const wrongId = { ...local, id: "other" };
  expect(() => ensurePersonalWorkspace(bundle, [wrongOwner])).toThrow("識別情報");
  expect(() => ensurePersonalWorkspace(bundle, [wrongId])).toThrow("識別情報");
});

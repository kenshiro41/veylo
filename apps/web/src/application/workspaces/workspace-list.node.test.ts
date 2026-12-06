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
  expect(() => reconcileWorkspaces([{ ...shared, keyVersion: 1 }], [shared])).toThrow("巻き戻し");
  expect(() => reconcileWorkspaces([{ ...shared, keyVersion: undefined }], [shared])).toThrow(
    "巻き戻し",
  );
  expect(reconcileWorkspaces([{ ...shared, keyVersion: 3 }], [shared])).toEqual([
    { ...shared, keyVersion: 3 },
  ]);
});

it("retains removed shared workspaces as revoked without duplicating active entries", () => {
  expect(reconcileWorkspaces([local], [local, shared])).toEqual([
    local,
    { ...shared, revoked: true },
  ]);
  expect(reconcileWorkspaces([shared], [local, shared])).toEqual([shared]);
  expect(shared.revoked).toBeUndefined();
});

it("inserts the personal workspace only when missing", () => {
  const list = [shared];
  expect(ensurePersonalWorkspace(bundle, list)).toEqual(personal);
  expect(list).toEqual([local, shared]);
  ensurePersonalWorkspace(bundle, list);
  expect(list).toEqual([local, shared]);
});

it("rejects unowned or unexpected personal workspace identities", () => {
  expect(() => ensurePersonalWorkspace(bundle, [{ ...local, ownerId: "other" }])).toThrow("識別情報");
  expect(() => ensurePersonalWorkspace(bundle, [{ ...local, id: "other" }])).toThrow("識別情報");
});

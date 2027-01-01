import * as v from "valibot";
import type { VaultPagesDependencies } from "@/application/vault-dependencies.client";
import {
  useVault,
  type VaultRuntime,
  assertWorkspaceWritable,
} from "@/application/vault-state.client";
import type { Item } from "@veylo/core";
import { itemKey, open, seal } from "@veylo/crypto";
import { envelopeSchema, requireValue } from "@veylo/shared";
import {
  dailyTitle,
  findDailyNote,
  dailySettingsSchema,
  defaultDailySettings,
  type DailySettings,
} from "./daily-note";
import {
  newSibling,
  newStandardTemplatePage,
  afterPageFlush,
  copyPage,
} from "./page-hierarchy.client";
import { findStandardTemplate } from "./standard-templates";

const recordSchema = v.object({
  keyVersion: v.pipe(v.number(), v.integer(), v.minValue(1)),
  encrypted: envelopeSchema,
});

export function dailySettingsStore(runtime: VaultRuntime) {
  const { accountId, workspaceId, bundle, phase } = useVault.getState();
  if (phase !== "open" || !workspaceId || !accountId || !bundle) {
    throw new Error("保管庫はロックされています");
  }
  const vault = requireValue(bundle.vaults.find((entry) => entry.kind === "notes"));
  const store = runtime.requireStore(accountId);
  const key = "daily-note:" + workspaceId;
  const { generation, accountGeneration, lockGeneration } = runtime;
  const assertCurrent = () => {
    const state = useVault.getState();
    if (
      runtime.locking ||
      runtime.changingWorkspace ||
      runtime.generation !== generation ||
      runtime.accountGeneration !== accountGeneration ||
      runtime.lockGeneration !== lockGeneration ||
      state.phase !== "open" ||
      state.workspaceId !== workspaceId ||
      state.accountId !== accountId
    ) {
      throw new Error("ワークスペースが変更されました");
    }
  };
  const aad = (version: number) =>
    JSON.stringify(["veylo", 1, "daily-note", accountId, workspaceId, vault.id, version]);
  return {
    async read(): Promise<DailySettings> {
      const row = await store.meta.get(key);
      assertCurrent();
      if (!row) return defaultDailySettings;
      const { keyVersion, encrypted } = v.parse(recordSchema, row.value);
      const bytes = await open(
        itemKey(runtime.keys, { vaultId: vault.id, keyVersion }),
        encrypted,
        aad(keyVersion),
      );
      assertCurrent();
      return v.parse(dailySettingsSchema, JSON.parse(new TextDecoder().decode(bytes)));
    },
    async write(settings: DailySettings) {
      assertWorkspaceWritable();
      const { keyVersion } = vault;
      const bytes = new TextEncoder().encode(
        JSON.stringify(v.parse(dailySettingsSchema, settings)),
      );
      const encrypted = await seal(
        itemKey(runtime.keys, { vaultId: vault.id, keyVersion }),
        bytes,
        aad(keyVersion),
      );
      assertCurrent();
      assertWorkspaceWritable();
      await store.meta.put({ key, value: { keyVersion, encrypted } });
    },
    assertCurrent,
  };
}

export async function openToday(
  runtime: VaultRuntime,
  actions: VaultPagesDependencies,
  create: (item: Item) => Promise<void>,
) {
  assertWorkspaceWritable();
  window.dispatchEvent(new Event("veylo:flush"));
  const store = dailySettingsStore(runtime);
  const settings = await store.read();
  store.assertCurrent();
  assertWorkspaceWritable();
  const date = new Date();
  const { parentId, templateId, format } = settings;
  const selectExisting = () => {
    const existing = findDailyNote(useVault.getState().items, date, settings);
    if (!existing) return false;
    useVault.setState({ selected: existing.id });
    return true;
  };
  if (selectExisting()) return;
  const title = dailyTitle(date, format);
  const standard = templateId && findStandardTemplate(templateId);
  if (templateId && !standard) {
    return afterPageFlush(runtime, actions, { id: templateId, loadBody: true }, () => {
      if (selectExisting()) return Promise.resolve();
      const copy = copyPage(runtime, templateId, "useTemplate", parentId);
      return create({ ...copy, title });
    });
  }
  const item = standard ? newStandardTemplatePage(standard.id, parentId) : newSibling(parentId);
  await create({ ...item, title });
}

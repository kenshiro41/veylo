import { expect, it, vi } from "vite-plus/test";
import {
  activeStore,
  lockVault,
  openVault,
  openDailyNote,
  readDailySettings,
  saveDailySettings,
  saveTemplate,
  useVault,
} from "@/application/vault.client";
import { initial, registerFixtureHooks, workspace } from "@/ui/ui.fixture";
import { requireValue } from "@veylo/shared";
registerFixtureHooks();

it("keeps encrypted workspace defaults across lock and copies a cached template under its parent offline", async () => {
  const { a, b } = await workspace();
  await saveTemplate(a.id);
  const templateId = requireValue(useVault.getState().selected);
  const settings = { format: "YYYY年MM月DD日", parentId: b.id, templateId } as const;
  await saveDailySettings(settings);
  const row = await requireValue(activeStore()).meta.get(
    "daily-note:" + useVault.getState().workspaceId,
  );
  expect(JSON.stringify(requireValue(row).value)).not.toContain(templateId);
  await lockVault();
  await openVault(initial.recoveryKey);
  vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
  expect(await readDailySettings()).toStrictEqual(settings);
  await openDailyNote();
  const state = useVault.getState();
  const note = requireValue(state.items.find((item) => item.id === state.selected));
  expect(note).toMatchObject({
    parentId: b.id,
    tags: a.tags,
    favorite: false,
  });
  expect(note.title).toMatch(/^\d{4}年\d{2}月\d{2}日$/);
  expect(note.template).toBeFalsy();
  expect(note.id).not.toBe(templateId);
  await saveDailySettings({ ...settings, templateId: null, parentId: null, format: "YYYY-MM-DD" });
  await openDailyNote();
  expect(useVault.getState().selected).toBe(note.id);
});

it("publishes a single root page for concurrent opens and refuses settings from another workspace", async () => {
  await workspace();
  const { workspaceId, items } = useVault.getState();
  await Promise.all([openDailyNote(), openDailyNote()]);
  expect(useVault.getState().items).toHaveLength(items.length + 1);
  const meta = requireValue(activeStore()).meta;
  await saveDailySettings({ format: "YYYY/MM/DD", parentId: null, templateId: null });
  const row = requireValue(await meta.get("daily-note:" + workspaceId));
  const other = crypto.randomUUID();
  useVault.setState({ workspaceId: other });
  expect((await readDailySettings()).format).toBe("YYYY-MM-DD");
  await meta.put({ ...row, key: "daily-note:" + other });
  await expect(openDailyNote()).rejects.toMatchObject({ name: "OperationError" });
  expect(useVault.getState().items).toHaveLength(items.length + 1);
  useVault.setState({ workspaceId });
});

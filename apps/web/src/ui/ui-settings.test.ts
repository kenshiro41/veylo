import { flushSync } from "react-dom";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import {
  estimateLocalBackupSize,
  lockVault,
  openAccountStore,
  openVault,
  save,
  useVault,
} from "@/application/vault.client";
import { currentDb, registerFixtureHooks, initial, mount, workspace } from "@/ui/ui.fixture";
import { setupSyncedVault } from "@veylo/crypto";
import { registerAccount } from "@veylo/storage";
import { version as appVersion } from "../../../../package.json";
import { testSession } from "../../../../tests/fixtures/session";
registerFixtureHooks();
it("finishes an outstanding backup size estimate before locking the vault", async () => {
  await workspace();
  let estimated = false;
  const estimate = estimateLocalBackupSize().then((bytes) => {
    estimated = true;
    return bytes;
  });
  try {
    const locking = lockVault();
    expect(useVault.getState().phase).toBe("open");
    await locking;
    expect(estimated).toBe(true);
    expect(useVault.getState().phase).toBe("locked");
  } finally {
    await estimate;
  }
});
it("shows the release version and fetches device data only when device settings are opened", async () => {
  await workspace();
  const version = `Veylo ${appVersion}`;
  await expect
    .element(page.getByRole("complementary").getByText(version, { exact: true }))
    .not.toBeInTheDocument();
  flushSync(() => useVault.setState({ selected: null, session: testSession() }));
  const requests = vi.fn(async (path: string) => {
    if (path === "/api/keys") return Response.json({ bundle: initial.bundle, version: 1 });
    if (path === "/api/sync?cursor=0") return Response.json({ events: [], cursor: 0, more: false });
    return Response.json(path === "/api/sessions" ? [{}] : []);
  });
  const deviceRequests = () =>
    requests.mock.calls
      .map(([path]) => path)
      .filter((path) => path === "/api/devices" || path === "/api/sessions");
  vi.stubGlobal("fetch", requests);
  await page.getByRole("button", { name: "設定とセキュリティ", exact: true }).click();
  await expect.element(page.getByRole("tablist", { name: "設定セクション" })).toBeVisible();
  await expect.element(page.getByRole("dialog").getByText(version, { exact: true })).toBeVisible();
  await expect
    .element(page.getByRole("tab", { name: "データとバックアップ", exact: true }))
    .toHaveAttribute("aria-selected", "true");
  await expect
    .element(page.getByRole("tab", { name: "ワークスペース", exact: true }))
    .toHaveAttribute("aria-selected", "false");
  await expect.element(page.getByRole("button", { name: "バックアップを書き出す" })).toBeVisible();
  await page.getByRole("tab", { name: "ワークスペース", exact: true }).click();
  await expect
    .element(page.getByRole("tab", { name: "ワークスペース", exact: true }))
    .toHaveAttribute("aria-selected", "true");
  await expect.element(page.getByRole("tabpanel", { name: "ワークスペース" })).toBeVisible();
  await expect.element(page.getByRole("heading", { name: "現在のワークスペース" })).toBeVisible();
  expect(deviceRequests()).toEqual([]);
  await page.getByRole("tab", { name: "アカウントと端末", exact: true }).click();
  await expect.element(page.getByText("有効なセッション 1件")).toBeVisible();
  expect(deviceRequests()).toEqual(["/api/devices", "/api/sessions"]);
});
it("maintains tabpanel targets for all tabs, roving tabindex, and arrow-key navigation", async () => {
  await workspace();
  await page.getByRole("button", { name: "設定とセキュリティ", exact: true }).click();
  const tabs = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
  expect(tabs).toHaveLength(4);
  for (const tab of tabs) {
    const controls = tab.getAttribute("aria-controls");
    expect(controls).toBeTruthy();
    const panel = controls ? document.getElementById(controls) : null;
    expect(panel?.getAttribute("role")).toBe("tabpanel");
    expect(panel?.getAttribute("aria-labelledby")).toBe(tab.id);
    const isSelected = tab.getAttribute("aria-selected") === "true";
    expect(tab.tabIndex).toBe(isSelected ? 0 : -1);
    expect(panel?.hidden).toBe(!isSelected);
    if (!isSelected) expect(panel?.childElementCount).toBe(0);
  }
  const generalTab = page.getByRole("tab", { name: "データとバックアップ", exact: true });
  const workspacesTab = page.getByRole("tab", { name: "ワークスペース", exact: true });
  const devicesTab = page.getByRole("tab", { name: "アカウントと端末", exact: true });
  const securityTab = page.getByRole("tab", { name: "セキュリティと復旧", exact: true });
  await generalTab.click();
  await userEvent.keyboard("{ArrowRight}");
  await expect.element(workspacesTab).toHaveFocus();
  await expect.element(workspacesTab).toHaveAttribute("aria-selected", "true");
  await expect.poll(() => workspacesTab.element()).toHaveProperty("tabIndex", 0);
  await expect.poll(() => generalTab.element()).toHaveProperty("tabIndex", -1);
  await expect.element(page.getByRole("tabpanel", { name: "ワークスペース" })).toBeVisible();
  await userEvent.keyboard("{ArrowRight}");
  await expect.element(devicesTab).toHaveFocus();
  await expect.element(devicesTab).toHaveAttribute("aria-selected", "true");
  await userEvent.keyboard("{ArrowLeft}");
  await expect.element(workspacesTab).toHaveFocus();
  await expect.element(workspacesTab).toHaveAttribute("aria-selected", "true");
  await userEvent.keyboard("{Home}");
  await expect.element(devicesTab).toHaveFocus();
  await expect.element(devicesTab).toHaveAttribute("aria-selected", "true");
  await userEvent.keyboard("{End}");
  await expect.element(workspacesTab).toHaveFocus();
  await userEvent.keyboard("{ArrowLeft}{ArrowLeft}");
  await expect.element(securityTab).toHaveFocus();
  await expect.element(securityTab).toHaveAttribute("aria-selected", "true");
});
it("moves selection and focus to device settings from the workspace panel", async () => {
  await workspace();
  await page.getByRole("button", { name: "設定とセキュリティ", exact: true }).click();
  const workspacesTab = page.getByRole("tab", { name: "ワークスペース", exact: true });
  const devicesTab = page.getByRole("tab", { name: "アカウントと端末", exact: true });
  await workspacesTab.click();
  await page.getByRole("button", { name: "端末管理を開く", exact: true }).click();
  await expect.element(devicesTab).toHaveFocus();
  await expect.element(devicesTab).toHaveAttribute("aria-selected", "true");
  await expect.poll(() => devicesTab.element()).toHaveProperty("tabIndex", 0);
  await expect.poll(() => workspacesTab.element()).toHaveProperty("tabIndex", -1);
  await expect.element(page.getByRole("tabpanel", { name: "アカウントと端末" })).toBeVisible();
  await expect
    .element(page.getByRole("heading", { name: "現在のワークスペース" }))
    .not.toBeInTheDocument();
});
it("lets the user adjust the auto-lock timeout between security-focused durations", async () => {
  localStorage.removeItem("veylo-auto-lock-minutes");
  await workspace();
  await page.getByRole("button", { name: "設定とセキュリティ", exact: true }).click();
  await page.getByRole("tab", { name: "セキュリティと復旧", exact: true }).click();
  const select = page.getByRole("combobox", { name: "自動ロックまでの時間", exact: true });
  await expect.element(select).toHaveValue("5");
  await select.selectOptions("15");
  expect(localStorage.getItem("veylo-auto-lock-minutes")).toBe("15");
  await select.selectOptions("30");
  expect(localStorage.getItem("veylo-auto-lock-minutes")).toBe("30");
  localStorage.removeItem("veylo-auto-lock-minutes");
});
it("offers cloud recovery setup in the security tab only for an approved device that needs it", async () => {
  const { bundle, keys, vakBytes } = await setupSyncedVault(initial.recoveryKey);
  keys.clear();
  vakBytes.fill(0);
  const store = await openAccountStore(bundle.id);
  registerAccount(bundle.id, "cloud", true);
  await store.meta.put({ key: "bundle", value: bundle });
  vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
  await openVault(initial.recoveryKey);
  mount();
  await page.getByRole("button", { name: "設定とセキュリティ", exact: true }).click();
  await page.getByRole("tab", { name: "セキュリティと復旧", exact: true }).click();

  const recovery = page.getByText("全端末喪失時の復旧を有効化", { exact: true });
  const session = { ...testSession(), hasRecoveryKey: false };
  useVault.setState({ session: { ...session, approved: false } });
  await expect.element(recovery).not.toBeInTheDocument();
  useVault.setState({ session });
  await recovery.click();
  await expect.element(page.getByRole("button", { name: "復旧用認証鍵を登録" })).toBeVisible();
  useVault.setState({ session: { ...session, hasRecoveryKey: true } });
  await expect.element(recovery).not.toBeInTheDocument();
});
it("isolates rotation and backup secret inputs and discards secrets when leaving a settings section", async () => {
  await workspace();
  await page.getByRole("button", { name: "設定とセキュリティ", exact: true }).click();
  await page.getByRole("tab", { name: "セキュリティと復旧", exact: true }).click();
  await page.getByText("暗号鍵の更新", { exact: true }).click();
  await expect.element(page.getByLabelText("復旧キー", { exact: true })).toHaveValue("");
  await page.getByLabelText("復旧キー", { exact: true }).fill("rotation recovery secret");
  await page.getByRole("tab", { name: "データとバックアップ", exact: true }).click();
  await expect.element(page.getByLabelText("復旧キーで確認", { exact: true })).toHaveValue("");
  await page.getByLabelText("復旧キーで確認", { exact: true }).fill("backup recovery secret");
  await page.getByRole("tab", { name: "セキュリティと復旧", exact: true }).click();
  await page.getByText("暗号鍵の更新", { exact: true }).click();
  await expect.element(page.getByLabelText("復旧キー", { exact: true })).toHaveValue("");
  await page.getByRole("tab", { name: "データとバックアップ", exact: true }).click();
  await expect.element(page.getByLabelText("復旧キーで確認", { exact: true })).toHaveValue("");
});
it("requires the saved replacement key and discards it on cancel or navigation", async () => {
  await workspace();
  await page.getByRole("button", { name: "設定とセキュリティ", exact: true }).click();
  await page.getByRole("tab", { name: "セキュリティと復旧", exact: true }).click();
  await page.getByText("暗号鍵の更新", { exact: true }).click();
  const start = page.getByRole("button", { name: "復旧キーも再発行する" });
  const saved = page.getByLabelText("保管した新しい復旧キー");
  const replace = page.getByRole("button", { name: "復旧キーを再発行して鍵を更新" });
  const shown = page.getByTestId("new-recovery-key");
  await start.click();
  const next = shown.element().textContent;
  await expect.element(replace).toBeDisabled();
  await saved.fill(initial.recoveryKey);
  await expect.element(replace).toBeDisabled();
  await saved.fill(next);
  await expect.element(replace).toBeEnabled();
  await page.getByRole("button", { name: "再発行を取り消す" }).click();
  await expect.element(shown).not.toBeInTheDocument();
  await start.click();
  expect(shown.element().textContent).not.toBe(next);
  await expect.element(saved).toHaveValue("");
  await page.getByRole("tab", { name: "データとバックアップ", exact: true }).click();
  await expect.element(shown).not.toBeInTheDocument();
});

it("searches page tags, selects multiple existing tags and saves additions and removals", async () => {
  const { a, b } = await workspace();
  const tags = page.getByRole("button", { name: /^タグ / });
  const search = page.getByRole("combobox", { name: "タグを検索", exact: true });
  await tags.click();
  await expect.element(page.getByRole("option", { name: "work", exact: true })).toBeVisible();
  await expect.element(page.getByRole("option", { name: "personal", exact: true })).toBeVisible();
  await search.fill("ERSON");
  await expect.element(page.getByRole("option", { name: "personal", exact: true })).toBeVisible();
  await expect
    .element(page.getByRole("option", { name: "work", exact: true }))
    .not.toBeInTheDocument();
  await page.getByRole("option", { name: "personal", exact: true }).click();
  expect(useVault.getState().items.find((item) => item.id === a.id)?.tags).toEqual([
    "work",
    "personal",
  ]);
  await search.fill("personal");
  await expect
    .element(page.getByRole("option", { name: "「personal」を追加", exact: true }))
    .not.toBeInTheDocument();
  await search.fill("新規タグ");
  await page.getByRole("option", { name: "「新規タグ」を追加", exact: true }).click();
  await search.fill("work");
  await page.getByRole("option", { name: "work", exact: true }).click();
  await page.getByLabelText("ページタイトル").click();
  await expect.element(tags).toHaveTextContent("personal, 新規タグ");
  await page
    .getByRole("navigation", { name: "ページ一覧" })
    .getByRole("button", { name: /Beta/ })
    .click();
  await expect.element(tags).toHaveTextContent("personal");
  await tags.click();
  await expect.element(search).toHaveValue("");
  await page.getByLabelText("ページタイトル").click();
  await page.getByRole("button", { name: "ロック", exact: true }).click();
  await openVault(initial.recoveryKey);
  expect(useVault.getState().items.find((item) => item.id === a.id)?.tags).toEqual([
    "personal",
    "新規タグ",
  ]);
  expect(useVault.getState().items.find((item) => item.id === b.id)?.tags).toEqual(["personal"]);
});
it.each([
  {
    description: "a tag name exceeds 40 characters",
    query: "あ".repeat(41),
    count: 1,
    message: "タグ名は40文字以内で入力してください。",
  },
  {
    description: "comma-separated additions exceed 20 tags",
    query: "追加1, 追加2",
    count: 19,
    message: "タグは1ページにつき20個まで登録できます。不要なタグを削除してから追加してください。",
  },
  {
    description: "selecting an existing tag exceeds 20 tags",
    query: "personal",
    count: 20,
    message: "タグは1ページにつき20個まで登録できます。不要なタグを削除してから追加してください。",
  },
])(
  "shows an actionable validation message when $description",
  async ({ query, count, message }) => {
    const { a } = await workspace();
    const tags = Array.from({ length: count }, (_, i) => `タグ${i}`);
    await save({ ...a, tags });
    const revisions = await currentDb().revisions.count();
    await page.getByRole("button", { name: /^タグ / }).click();
    await page.getByRole("combobox", { name: "タグを検索", exact: true }).fill(query);
    await page
      .getByRole("option", {
        name: query === "personal" ? query : `「${query}」を追加`,
        exact: true,
      })
      .click();
    const alert = page.getByRole("alert").filter({ hasText: message });
    await expect.element(alert).toBeVisible();
    await expect.element(alert).toHaveTextContent(message);
    expect(useVault.getState().items.find((item) => item.id === a.id)?.tags).toEqual(tags);
    expect(await currentDb().revisions.count()).toBe(revisions);
  },
);

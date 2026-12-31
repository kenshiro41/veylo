import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import * as crdt from "@/application/pages/page-crdt.client";
import { PageEditStaging, captureEditor } from "@/application/pages/page-save.client";
import { VaultRuntime } from "@/application/vault-state.client";
import { createItem } from "@veylo/core";

const pages: crdt.PageDocument[] = [];
afterEach(() => {
  for (const page of pages.splice(0)) page.doc.destroy();
});

function setup() {
  const runtime = new VaultRuntime();
  runtime.crdt = crdt;
  const item = { ...createItem(), blocks: [{ type: "paragraph", content: "base" }] };
  const page = crdt.loadPage(item, crypto.randomUUID());
  pages.push(page);
  runtime.pageDocuments.set(item.id, page);
  return { runtime, item, page };
}

describe("PageEditStaging", () => {
  it("chains successive edits through the previous ready snapshot", async () => {
    const { runtime, item, page } = setup();
    const staging = new PageEditStaging(runtime);
    runtime.pageDocuments.delete(item.id);
    const assertScope = vi.fn();
    const first = staging.stage(
      { item: { ...item, title: "first" }, deleted: false, mode: "edit" },
      { id: "vault", keyVersion: 1 },
      async () => page,
      assertScope,
    );
    const second = staging.stage(
      { item: { ...item, order: 42 }, previous: item, deleted: false, mode: "edit" },
      { id: "vault", keyVersion: 1 },
      async () => page,
      assertScope,
    );
    expect((await first.ready).value.title).toBe("first");
    expect((await second.ready).value).toMatchObject({ title: "first", order: 42 });
  });

  it("release only removes the entry it created", () => {
    const { runtime, item, page } = setup();
    const staging = new PageEditStaging(runtime);
    const args = { item, deleted: false, mode: "edit" as const };
    const first = staging.stage(
      args,
      { id: "vault", keyVersion: 1 },
      async () => page,
      () => {},
    );
    const second = staging.stage(
      args,
      { id: "vault", keyVersion: 1 },
      async () => page,
      () => {},
    );
    first.release();
    expect(runtime.pendingPageEdits.get(item.id)).toBe(second);
    second.release();
    expect(runtime.pendingPageEdits.has(item.id)).toBe(false);
  });

  it("keeps direct captures on the same document but merges prior metadata edits", async () => {
    const { runtime, item, page } = setup();
    const staging = new PageEditStaging(runtime);
    const vault = { id: "vault", keyVersion: 1 };
    const stageCapture = () => {
      const captured = captureEditor(runtime, page);
      return staging.stage(
        { ...captured, deleted: false },
        vault,
        async () => page,
        () => {},
      );
    };
    const loadPage = vi.fn(crdt.loadPage);
    runtime.crdt = { ...crdt, loadPage };
    const first = stageCapture();
    const second = stageCapture();
    expect((await first.ready).directCapture).toBeDefined();
    expect((await second.ready).directCapture).toBeDefined();
    expect(loadPage).not.toHaveBeenCalled();
    staging.stage(
      { item: { ...item, title: "queued" }, previous: item, deleted: false, mode: "edit" },
      vault,
      async () => page,
      () => {},
    );
    const merged = await stageCapture().ready;
    expect(merged.directCapture).toBeUndefined();
    expect(merged.value.title).toBe("queued");
  });

  it("retries the failed predecessor only while the edit scope remains valid", async () => {
    const { runtime, item, page } = setup();
    runtime.pageDocuments.clear();
    const staging = new PageEditStaging(runtime);
    const load = vi.fn(async () => page).mockRejectedValueOnce(new Error("temporary"));
    const scope = vi.fn();
    const stage = (title: string) =>
      staging.stage(
        { item: { ...item, title }, deleted: false, mode: "edit" },
        { id: "vault", keyVersion: 1 },
        load,
        scope,
      );
    const first = stage("first");
    const second = stage("second");
    await expect(second.ready).rejects.toThrow("temporary");
    scope.mockImplementationOnce(() => {
      throw new Error("locked");
    });
    await expect(second.retry()).rejects.toThrow("locked");
    expect(load).toHaveBeenCalledTimes(1);
    expect((await second.retry()).value.title).toBe("second");
    expect((await first.ready).value.title).toBe("first");
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("rejects a captured branch whose CRDT history cannot be merged", async () => {
    const { runtime, item, page } = setup();
    const staging = new PageEditStaging(runtime);
    const first = staging.stage(
      { item: { ...item, title: "queued" }, deleted: false, mode: "edit" },
      { id: "vault", keyVersion: 1 },
      async () => page,
      () => {},
    );
    const other = crdt.loadPage({ ...item, title: "other" }, crypto.randomUUID());
    pages.push(other);
    runtime.pageDocuments.set(item.id, other);
    const captured = captureEditor(runtime, other);
    const second = staging.stage(
      { item: { ...item, title: "captured" }, deleted: false, mode: captured.mode },
      { id: "vault", keyVersion: 1 },
      async () => other,
      () => {},
    );
    await first.ready;
    await expect(second.ready).rejects.toThrow("ページの変更履歴が一致しません");
  });
});

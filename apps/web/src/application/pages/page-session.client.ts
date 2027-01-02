import { type VaultErrors } from "@/application/account/session-failure.client";
import { reportFrontendException } from "@/application/observability/error-tracking.client";
import { type VaultRuntime, useVault } from "@/application/vault-state.client";

type Dependencies = {
  errors: Pick<VaultErrors, "report">;
  collaboration?: { clear: () => void };
};
const set = useVault.setState;
export class PageSession {
  constructor(
    private runtime: VaultRuntime,
    private actions: Dependencies,
  ) {}
  markPageDirty = (id: string) => {
    const sequence = ++this.runtime.editSequence;
    this.runtime.dirtyPages.set(id, sequence);
    set({ unsaved: this.runtime.dirtyPages.size });
    return sequence;
  };
  savedPage = (id: string, sequence: number) => {
    if (this.runtime.dirtyPages.get(id) === sequence) this.runtime.dirtyPages.delete(id);
    set({
      unsaved: this.runtime.dirtyPages.size,
      ...(this.runtime.dirtyPages.size === 0 ? { saveFailed: false } : {}),
    });
  };
  failedSave = (error: unknown) => {
    set({ saveFailed: true });
    reportFrontendException(error, { category: "indexeddb", operation: "idb_save" });
    this.actions.errors.report(error);
  };
  assertSaved = () => {
    if (this.runtime.dirtyPages.size) {
      throw new Error("この端末に保存できていない変更があります。保存を再試行してください");
    }
  };
  hasPageDocument = (id: string) => this.runtime.pageDocuments.has(id);
  pageDocument = (id: string) => {
    const page = this.runtime.pageDocuments.get(id);
    if (!page) throw new Error("ページが見つかりません");
    this.runtime.pageDocuments.delete(id);
    this.runtime.pageDocuments.set(id, page);
    return page;
  };
  clearPages = (closeConnection = true) => {
    this.actions.collaboration?.clear();
    if (closeConnection) {
      this.runtime.stopWatching?.();
      this.runtime.socket?.close();
      this.runtime.stopWatching = this.runtime.socket = undefined;
    }
    for (const page of this.runtime.pageDocuments.values()) page.doc.destroy();
    this.runtime.pageDocuments.clear();
    this.runtime.loadedPages.clear();
    this.runtime.loadedNavigation.clear();
    this.runtime.displayedItems.clear();
    this.runtime.pageSearchIndex.clear();
    this.runtime.pageBacklinkIndex.clear();
    this.runtime.loadedVaultId = null;
    this.runtime.loadedGeneration = -1;
    this.runtime.loadedAccountGeneration = -1;
    for (const url of this.runtime.attachmentUrls) this.runtime.releaseAttachmentUrl(url);
    this.runtime.pendingPageEdits.clear();
    this.runtime.dirtyPages.clear();
    set({ unsaved: 0, saveFailed: false, uncachedPages: new Set() });
  };
}

import { runtime } from "@/application/vault-runtime.client";
import { closeAccountStore, lockVault } from "@/application/vault.client";
import { deleteAllAccountStores } from "../../packages/storage/src/index";

export async function disposeTestVault() {
  try {
    await lockVault(false, false);
  } finally {
    // Background sync reports its own errors; wait for the existing work without requesting sync.
    await runtime.syncDone?.catch(() => {});
    closeAccountStore();
    await deleteAllAccountStores();
  }
}

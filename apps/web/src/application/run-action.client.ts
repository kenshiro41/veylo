import { report } from "@/application/vault.client";

export function run(action: () => Promise<unknown>) {
  (async () => {
    await action();
  })().catch(report);
}

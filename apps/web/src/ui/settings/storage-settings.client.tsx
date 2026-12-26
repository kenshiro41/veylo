import { useEffect, useState } from "react";
import { isCloudAccount, useVault } from "@/application/vault.client";
import { useAsyncAction } from "@/ui/hooks/use-async-action";
import { Banner } from "@/ui/primitives/banner.client";
import { Button } from "@/ui/primitives/button.client";
import { SectionHeading } from "@/ui/primitives/section-heading.client";
import styles from "@/ui/settings/settings.module.css";

type Persistence = "checking" | "unknown" | "unsupported" | "available" | "denied" | "granted";
const labels = {
  checking: "永続化の状態を確認中…",
  unknown: "永続化の状態を確認できません",
  unsupported: "この環境では永続化を申請できません",
  available: "永続化されていません",
  denied: "永続化は許可されませんでした",
  granted: "永続化が許可されています",
};

async function persistence(browser: { storage?: Partial<StorageManager> }): Promise<Persistence> {
  const storage = browser.storage;
  if (await storage?.persisted?.()) return "granted";
  return storage?.persist ? "available" : "unsupported";
}

async function estimate() {
  const { usage, quota } = await navigator.storage.estimate();
  if (
    usage !== undefined &&
    quota !== undefined &&
    Number.isFinite(usage) &&
    usage >= 0 &&
    Number.isFinite(quota) &&
    quota > 0
  ) {
    return { usage, quota };
  }

  return null;
}

function useStorageStatus() {
  const [state, setState] = useState<Persistence>("checking");
  const [size, setSize] = useState<Awaited<ReturnType<typeof estimate>>>();
  const { busy, perform } = useAsyncAction();
  useEffect(() => {
    let active = true;
    persistence(navigator).then(
      (value) => active && setState(value),
      () => active && setState("unknown"),
    );
    estimate().then(
      (value) => active && setSize(value),
      () => active && setSize(null),
    );
    return () => {
      active = false;
    };
  }, []);
  const request = () =>
    perform(
      async () => {
        try {
          return await navigator.storage.persist();
        } catch {
          return false;
        }
      },
      "",
      (allowed) => setState(allowed ? "granted" : "denied"),
    );
  return { state, size, busy, request };
}

function mib(bytes: number) {
  return (bytes / (1024 * 1024)).toFixed(1);
}

export function StorageSettings() {
  const { state, size, busy, request } = useStorageStatus();
  const local = useVault((s) => !isCloudAccount(s));
  const pending = useVault((s) => s.pending);
  return (
    <>
      <SectionHeading>ブラウザの保存領域</SectionHeading>
      <div className={styles.estimate}>
        <output>
          {size &&
            `サイト全体の使用量 約 ${mib(size.usage)} MiB / 上限 約 ${mib(size.quota)} MiB · `}
          {size === null && "サイト全体の使用量を確認できません · "}
          {labels[state]}
        </output>
        <p>永続化はブラウザによる自動削除を抑えます。手動削除や端末の故障には備えられません。</p>
        {local ? (
          <p>この端末だけに保存されます。暗号化バックアップを別の場所に保管してください。</p>
        ) : (
          pending > 0 && (
            <p>
              未同期の変更が{pending}
              件あります。同期が完了するまでサイトデータを削除しないでください。
            </p>
          )
        )}
      </div>
      {size && size.usage >= size.quota * 0.9 && (
        <Banner title="保存領域が残りわずかです">
          <p>
            暗号化バックアップを確認し、サイトデータを削除せずに端末の空き容量を増やしてください。
          </p>
        </Banner>
      )}
      {(state === "available" || state === "denied") && (
        <Button label="永続化を申請" onClick={request} busy={busy} />
      )}
    </>
  );
}

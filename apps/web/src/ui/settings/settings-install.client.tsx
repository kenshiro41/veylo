import { promptPwaInstall, usePwaInstall } from "@/application/lifecycle/pwa-install.client";
import { run } from "@/ui/hooks/use-async-action";
import { Button } from "@/ui/primitives/button.client";
import { Icon } from "@/ui/primitives/icon";
import { SectionHeading } from "@/ui/primitives/section-heading.client";
import styles from "@/ui/settings/settings.module.css";

const handleInstall = () => run(promptPwaInstall);

/** Non-intrusive install control shown only inside Settings when not yet installed. */
export function SettingsInstallAction() {
  const state = usePwaInstall();
  if (state === "installed" || state === "unavailable") return null;
  return (
    <>
      <SectionHeading>アプリとして使う</SectionHeading>
      {state === "prompt" ? (
        <Button
          label="アプリをインストール"
          icon={<Icon name="download" />}
          onClick={handleInstall}
        />
      ) : (
        <p className={styles.estimate}>
          共有メニューから「ホーム画面に追加」を選ぶとアプリとして使えます。
        </p>
      )}
    </>
  );
}

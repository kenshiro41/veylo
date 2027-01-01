import { useEffect, useState } from "react";
import { loadPushSettings, togglePush, type PushSettings } from "@/application/devices/push.client";
import { usePwaInstall } from "@/application/lifecycle/pwa-install.client";
import { useAsyncAction } from "@/ui/hooks/use-async-action";
import { Button } from "@/ui/primitives/button.client";
import { Notice } from "@/ui/primitives/notice.client";
import { SectionHeading } from "@/ui/primitives/section-heading.client";

function usePushSettings() {
  const iosTab = usePwaInstall() === "ios-manual";
  const [settings, setSettings] = useState<PushSettings | null>();
  const [error, setError] = useState("");
  const { busy, perform } = useAsyncAction();
  useEffect(() => {
    if (iosTab) return;
    const controller = new AbortController();
    const { signal } = controller;
    loadPushSettings(signal).then(
      (result) => {
        if (!signal.aborted) setSettings(result);
        return;
      },
      () => {
        if (!signal.aborted) setError("通知の設定を取得できませんでした。");
      },
    );
    return () => controller.abort();
  }, [iosTab]);
  const toggle = () => {
    if (!settings) return;
    setError("");
    return perform(
      () => togglePush(settings),
      "",
      (endpoint) => {
        setSettings({ ...settings, endpoint });
        if (!endpoint && !settings.endpoint) setError("ブラウザーの設定で通知を許可してください。");
      },
      () => setError("通知の設定を変更できませんでした。もう一度お試しください。"),
    );
  };
  return { settings, iosTab, busy, toggle, error };
}

export function PushNotificationSettings() {
  const { settings, iosTab, busy, toggle, error } = usePushSettings();
  const unavailable = iosTab
    ? "通知を受け取るには「ホーム画面に追加」してアプリを開いてください。"
    : settings === null
      ? "この環境ではプッシュ通知を利用できません。"
      : settings && !settings.publicKey && !settings.endpoint
        ? "プッシュ通知は現在利用できません。"
        : "";
  return (
    <>
      <SectionHeading>メンションと端末承認</SectionHeading>
      <Button
        label={settings?.endpoint ? "プッシュ通知を無効にする" : "プッシュ通知を有効にする"}
        disabled={!settings || !!unavailable}
        busy={busy}
        onClick={toggle}
      />
      {unavailable && <Notice>{unavailable}</Notice>}
      {error && <Notice variant="error">{error}</Notice>}
    </>
  );
}

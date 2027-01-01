import { useEffect, useState, type SubmitEvent } from "react";
import * as v from "valibot";
import {
  dailyFormats,
  dailySettingsSchema,
  defaultDailySettings,
  type DailySettings,
} from "@/application/pages/daily-note";
import { STANDARD_PAGE_TEMPLATES } from "@/application/pages/standard-templates";
import { readDailySettings, saveDailySettings, useVault } from "@/application/vault.client";
import { useAsyncAction } from "@/ui/hooks/use-async-action";
import { Button } from "@/ui/primitives/button.client";
import { Field } from "@/ui/primitives/field.client";
import { Notice } from "@/ui/primitives/notice.client";
import { SectionHeading } from "@/ui/primitives/section-heading.client";

function useDailySettings() {
  const [settings, setSettings] = useState<DailySettings | null>(null);
  const [failed, setFailed] = useState(false);
  const { perform, busy, message } = useAsyncAction();
  useEffect(() => {
    let active = true;
    readDailySettings().then(
      (result) => active && setSettings(result),
      () => {
        if (active) {
          setFailed(true);
          setSettings(defaultDailySettings);
        }
      },
    );
    return () => {
      active = false;
    };
  }, []);
  const submit = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    return perform(
      () =>
        saveDailySettings(
          v.parse(dailySettingsSchema, {
            format: data.get("format"),
            parentId: data.get("parentId") || null,
            templateId: data.get("templateId") || null,
          }),
        ),
      "デイリーノートの設定を保存しました",
      () => setFailed(false),
    );
  };
  return { settings, failed, submit, busy, message };
}

export function DailyNoteSettings() {
  const items = useVault((state) => state.items);
  const { settings, failed, submit, busy, message } = useDailySettings();
  if (!settings) return null;
  return (
    <>
      <SectionHeading>デイリーノート</SectionHeading>
      {failed && (
        <Notice variant="error">設定を読み込めませんでした。保存すると設定を置き換えます。</Notice>
      )}
      <form onSubmit={submit}>
        <Field label="日付の形式">
          <select name="format" defaultValue={settings.format}>
            {dailyFormats.map((format) => (
              <option key={format}>{format}</option>
            ))}
          </select>
        </Field>
        <Field label="保存先の親ページ">
          <select name="parentId" defaultValue={settings.parentId ?? ""}>
            <option value="">ルート</option>
            {items
              .filter((item) => !item.template)
              .map((item) => (
                <option key={item.id} value={item.id}>
                  {item.title}
                </option>
              ))}
          </select>
        </Field>
        <Field label="既定のテンプレート">
          <select name="templateId" defaultValue={settings.templateId ?? ""}>
            <option value="">空のページ</option>
            <optgroup label="標準テンプレート">
              {STANDARD_PAGE_TEMPLATES.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.title}
                </option>
              ))}
            </optgroup>
            {items
              .filter((item) => item.template)
              .map((item) => (
                <option key={item.id} value={item.id}>
                  {item.title}
                </option>
              ))}
          </select>
        </Field>
        <Button type="submit" label="デイリーノートの設定を保存" busy={busy} />
        {message && <Notice variant="success">{message}</Notice>}
      </form>
    </>
  );
}

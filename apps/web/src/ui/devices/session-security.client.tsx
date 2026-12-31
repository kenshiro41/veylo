import { formatDateTime } from "@/ui/format-date-time";
import { Button } from "@/ui/primitives/button.client";
import { Disclosure } from "@/ui/primitives/disclosure.client";
import { Icon } from "@/ui/primitives/icon";
import type { api } from "@veylo/api-client";
import deviceStyles from "@/ui/devices/devices.module.css";
import styles from "@/ui/primitives/surface.module.css";

type Session = Awaited<ReturnType<typeof api.v1.sessions.list>>[number];
type SecurityEvent = Awaited<ReturnType<typeof api.v1.sessions.events>>[number];

function securityEventLabel(kind: SecurityEvent["kind"]) {
  return {
    login: "ログイン",
    passkey_added: "パスキーを追加",
    passkey_revoked: "パスキーを失効",
    device_approved: "端末を承認",
    device_revoked: "端末を失効",
    recovery: "復旧操作",
    recovery_changed: "復旧手段を変更",
  }[kind];
}

export function SessionRows({
  sessions,
  busy,
}: {
  busy: boolean;
  sessions: (Session & { deviceName?: string; end: () => Promise<void> })[];
}) {
  return (
    <div>
      {sessions.map((session) => {
        return (
          <div key={session.managementId} className={deviceStyles.row}>
            <span className={deviceStyles.icon} aria-hidden="true">
              <Icon name="shield" />
            </span>
            <div className={deviceStyles.body}>
              <strong>
                {session.deviceName ?? "不明な端末"}
                {session.current ? " · このセッション" : ""}
              </strong>
              <small>開始 {formatDateTime(session.createdAt)}</small>
            </div>
            {!session.current && (
              <Button label="終了" size="sm" busy={busy} onClick={session.end} />
            )}
          </div>
        );
      })}
    </div>
  );
}

export function SecurityEvents({
  events,
  error,
  retry,
}: {
  events: SecurityEvent[] | undefined;
  error: boolean;
  retry: () => Promise<unknown>;
}) {
  if (error) {
    return (
      <div className={styles.actionsCompact}>
        <span>通知を取得できませんでした。承認済み端末で再試行してください。</span>
        <Button label="再試行" size="sm" onClick={retry} />
      </div>
    );
  }
  if (!events) return null;
  if (events.length === 0) return <p>最近のセキュリティ通知はありません。</p>;
  const rows = events.map((event) => (
    <div key={event.id} className={deviceStyles.row}>
      <div className={deviceStyles.body}>
        <strong>{securityEventLabel(event.kind)}</strong>
        <small>{formatDateTime(event.createdAt)}</small>
      </div>
    </div>
  ));
  return (
    <>
      {rows[0]}
      {rows.length > 1 && <Disclosure summary="以前の通知">{rows.slice(1)}</Disclosure>}
    </>
  );
}

import type { api } from "@veylo/api-client";
import {
  MAX_API_BODY_BYTES,
  MAX_KEY_UPDATE_GRANTS,
  type KeysUpdateBody,
} from "@veylo/shared/requests";

export function assertRotationRecipientLimit(
  devices: Awaited<ReturnType<typeof api.v1.devices.list>>,
) {
  const enrolled = new Set(
    devices
      .filter(
        ({ status, signPublicKey, encryptPublicKey }) =>
          status === "approved" && signPublicKey && encryptPublicKey,
      )
      .map(({ id }) => id),
  );
  if (enrolled.size > MAX_KEY_UPDATE_GRANTS) {
    throw new Error(
      `鍵を配布できる承認済み端末は${MAX_KEY_UPDATE_GRANTS}台までです。「アカウントと端末」で不要な端末を失効し、配布先を確認し直してください`,
    );
  }
}

export function assertRotationBodyLimit(body: KeysUpdateBody) {
  if (new TextEncoder().encode(JSON.stringify(body)).byteLength > MAX_API_BODY_BYTES) {
    throw new Error(
      "鍵の更新データが送信上限を超えました。端末や共有先を削除せず、現在の復旧キーと未送信の編集を保管してください",
    );
  }
}

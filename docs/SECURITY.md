# セキュリティ設計

## 脅威モデル

サーバー / R2 / D1 / ローカル永続ストアの内容を取得しても、本文の復号には、保管庫で設定したパスキーの PRF、マスターパスワード、または復旧キーが必要です。サーバーには暗号文、ラップ済み鍵、Passkey 公開鍵と同期 / 認証メタデータが見えます。ID、Vault 種別、サイズ、更新日時、削除、端末、アクセス頻度は隠しません。

解除中の同一オリジン JavaScript、侵害されたブラウザ / 拡張機能 / OS、メモリや画面を読める攻撃者は保護対象外です。悪意あるアプリ配信サーバーによる新しい JavaScript の配布も、Web アプリの E2EE 自体では防げません。

## 暗号形式 v1

| 用途          | 方式                                                                                 |
| ------------- | ------------------------------------------------------------------------------------ |
| KEK           | Argon2id、salt 16 bytes、memory 65536 KiB、iterations 3、parallelism 1、出力32 bytes |
| VMK           | notes Vault 用に CSPRNG で生成した32 bytes                                           |
| Item Key      | リビジョンごとに新しく生成する32 bytes                                               |
| 暗号 / ラップ | AES-256-GCM、IV 12 bytes、tag 128 bits、用途別 AAD                                   |
| 復旧キー      | CSPRNG 32 bytes、base64url。独立した鍵で VMK をラップ                                |

暗号 envelope は `{v:1, iv, data}`。`data` は GCM tag を含みます。AAD は JSON 配列で順序を固定し、`veylo` / 形式バージョン / 用途 / Vault・Item ID / revision / 鍵バージョン / 更新日時 / tombstone を結合します。VMK ラップでは鍵束ID、Vault ID、バージョン、master / recovery を結合。IV は毎回新しく生成し、ラップと本文を別の用途に束縛します。Item 本文は 256 bytes 以上かつ縮小する場合のみ暗号化前に `[0x00, 0x01]` フレーミングで bounded deflate 圧縮し、復号時は AES-GCM タグと AAD の検証成功後にだけ上限 4 MiB のストリーミング展開（`MAX_ITEM_PLAINTEXT_BYTES`、超過・破損時は `SyntaxError` で拒否し平文バッファをゼロ化）を行います。なお脅威モデル上暗号文長は秘匿対象外であり、圧縮によるサイズ変動が攻撃者間の圧縮オラクル（選択平文と同居秘密の混在）にならない範囲（単一ページの暗号化アイテム内かつ信頼された利用者/同一保管庫入力のみ）に限定されます。

VMK と KEK は非 extractable な CryptoKey としてメモリに持ちます。raw key の一時 Uint8Array は使用後にゼロ化し、ロック時に参照と復号済み UI を破棄します。JavaScript の文字列や GC に対する確実なメモリ消去は保証できません。

マスターパスワード変更は新 salt と新 KEK で現行 / 過去 VMK を再ラップし、本文を再暗号化しません。復旧キーでも同じ変更が可能です。VMK ローテーションでは新 VMK を生成し、現在のメモ Vault の全アイテムを再暗号化します。過去の VMK は暗号化履歴 / 既存添付 / オフライン端末のためにラップした状態で保持します。既に取得した過去データへのアクセスを消す操作ではありません。

### 鍵ローテーションの実装経路とデータの鍵依存関係

他端末の失効または他端末を一括失効する2要素復旧の後、同じアカウントと端末で保管庫を開くと鍵更新の案内を表示します。失効により対象端末のセッションと Grant を削除し、利用者が個人保管庫の更新を確定すると VAK と個人 VMK の世代が進みます。その後、所有するワークスペースでは共有停止を伴う鍵更新を選べます。共有の新しい VMK は更新済みの個人 VMK でラップするため、旧個人 VMK ではそのラップを解除できません。参加先の共有鍵更新は各ワークスペースの所有者が行います。案内はページを開いている間だけ保持します。

現行コードのローテーション経路は、方式と対象スコープごとに次のとおり分担しています。

1. **同期保管庫（`passkeyAccess`）の VAK + 個人 `notes` VMK ローテーション**:
   - **UI → クライアント**: `RotationSettings`（`apps/web/src/ui/settings/rotation-settings.client.tsx`）→ `VaultLifecycle.rotate` → `VaultRotation.publishSyncedRotation`（`apps/web/src/application/lifecycle/vault-rotation.client.ts`）→ `rotateVaultWithNewAccessKey` / `rewrapVaults`（`packages/crypto/src/vault-access.ts`、`vault-helpers.ts`）。実行前に進行中の `syncDone` と `writes` を待機し、`requireKeyChangeCloud`（`passkeyAccess` 保管庫はオフライン単独実行を拒否）と `assertPasskey(true)` で再認証します。`rotateVaultWithNewAccessKey` は新しい 256bit `VAK`（`passkeyAccess.keyVersion + 1`）と新しい個人 `notes` `VMK`（`vault.keyVersion + 1`）を同時に生成し、現行・`previous` を含む全 Vault の `master` ラップを新 `VAK` で再ラップ（`recovery` ラップは不変のまま `preservesRecoveryKeys` で保護）し、現在の認証器に PRF があればその 1 件だけを新 `credentials` へ残します。続いて `unlockWithAccessKey` で鍵束の復号可能性を事前検証した後、`createGrantsForDevices`（`apps/web/src/application/devices/device-identity.client.ts`）で全 `approved` 端末向けの新世代署名付き `DeviceKeyGrant` を生成し、`POST /api/keys` へ送信します。
   - **サーバー → D1**: `POST /api/keys`（`apps/api/src/account/account-routes.ts`）は `bundleVersion` CAS、`validKeyBundleTransition`（`preservesPasskeyAccess` / `preservesRecoveryKeys` / `n.keyVersion <= v.keyVersion + 1`）、`validateNextAccessKeyUpdate`（`nextAccessKeyVersion === currentAkv + 1`）、および全鍵登録済み `approved` 端末の署名付き Grant を検証し、`D1AccountRepository.updateKeys`（`packages/db/src/accounts.ts`）の単一 D1 バッチで `users.bundle` / `bundle_version` / `access_key_version` 更新・新 Grant の upsert・旧世代 Grant 削除を確定し、`users_key_projection` トリガー（`packages/db/migrations/0002_workspaces.sql`）で `vaults.key_version`（`kind != 'workspace'`）と `vault_keys` を同期更新します。なお API / D1 は `VAK` のみの更新（`n.keyVersion === v.keyVersion` かつ `nextAccessKeyVersion === currentAkv + 1`）も許容しますが、現行クライアントの `rotate` は常に `VAK` と個人 `notes` `VMK` を一括更新します。
2. **ローカル / 従来パスワード保管庫の VMK / KEK 変更**:
   - `rotateVault`（`packages/crypto/src/index.ts`）が `vault.keyVersion + 1` の新 VMK のみを生成し、`changePassword` が Argon2id salt / KEK のみを更新して現行・過去 VMK を再ラップします。
3. **共有ワークスペース鍵のローテーション**:
   - `VaultWorkspaces.stopSharing`（`apps/web/src/application/workspaces/vault-workspaces.client.ts`）→ `rotateWorkspace`（`packages/crypto/src/workspaces.ts`）→ `POST /api/workspaces/:id/stop-sharing`（`apps/api/src/workspaces/workspaces-routes.ts`、`packages/db/src/vaults.ts`）。新鍵を既存連結配列へ追記して `workspace.keyVersion + 1` とし、所有者の現行個人 `notes` `VMK`（`wrapWorkspaceKey`）で再ラップします。

| データ種別                                                                           | 暗号化・ラップ鍵（AAD束縛）                                                     | ローテーション時の扱いと整合性保証                                                                                                                                                                                                                                                                                                                                                                                        |
| ------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 個人ノート現行本文・一覧（`db.items` / D1 `sync_events` / `navigation`）             | 現行個人 `notes` `VMK`（`vaultId`, `keyVersion`）                               | `rotate()` 内で全対象行を復号・`itemSchema` 検証・新 `keyVersion` で再暗号化し `db.save` でキュー投入。別端末の旧 `keyVersion` 書込みは `D1ItemRepository.push` / `pushPage` が `422 KEY_REFRESH_REQUIRED` で拒否し、クライアントは `connectKeys` → 再解除後に `upgradeQueuedItems` で再暗号化して再送する                                                                                                                |
| 変更履歴・競合スナップショット（`db.revisions` / D1 `sync_events` / `db.conflicts`） | 作成当時の `VMK`（`vault.previous` で保持）                                     | 再暗号化しない。`unlockWithKey` が `[...vault.previous, vault]` を `${vaultId}:${keyVersion}` で `Unlocked` Map へ展開し、`itemKey` が履歴・競合双方の世代を引く                                                                                                                                                                                                                                                          |
| 未送信オフライン編集（`db.queue`）                                                   | 編集時点の `VMK`                                                                | ローテーション端末では `rotate()` の再暗号化で新世代へ置換。他端末・`saveKeyBundle` 失敗復帰時の旧世代キューは再解除後の `prepareWrites` → `upgradeQueuedItems` が `itemKey` で復号し現行世代へ再暗号化してから同期する                                                                                                                                                                                                   |
| 添付ファイル（`db.attachments` / D1 `attachments` / R2）                             | 作成・登録当時の `VMK`（`vaultId`, `keyVersion`）                               | 登録済み（`uploaded: 1`）は R2 上で不変のまま過去 `VMK` で復号可能。未登録（`uploaded: 0`）は `syncOpenVault` が添付のみの保管庫も走査し、`uploadPendingAttachment` がサーバー既存確認（404 時のみ現行 `VMK` へ再暗号化）のうえ `PUT /api/files/:id` を行う。旧世代での新規 `PUT` は API・D1 とも `422` / 0 行で拒否する                                                                                                  |
| 共有ワークスペース `access`・個人ワークスペースカスタム名（`workspaces`）            | 作成・変更時点の個人 `notes` `VMK`（`access.keyVersion`）およびワークスペース鍵 | `workspace.access` はラップ時の個人 `keyVersion` を保持し、`workspaceKeyBytes` が `itemKey` で過去個人 `VMK` も引けるため再ラップ不要。個人ワークスペース名も `decryptWorkspaceName` が `vault.previous` を遡って復号する                                                                                                                                                                                                 |
| 暗号化バックアップ（`createBackup` / `verifyBackup`）                                | `bundle`（現行・過去 `VMK`）+ マニフェスト（現行個人 `notes` `VMK`）            | 混合世代の `items`・`attachments`・共有 `workspaces` を含めて検証・復元可能。`verifyLocalKeys` が `items`/`revisions`/`queue`/`conflicts`/`attachments`/共有 `workspaces` の全世代鍵を事前検証する                                                                                                                                                                                                                        |
| `passkeyAccess` / `device_key_grants`                                                | 256bit `VAK`（`accessKeyVersion`）を復旧鍵 / PRF / ECDH Grant で保護            | 他端末が `connect("login")` で新 `passkeyAccess` から外れた PRF パスキーを使った場合も `unwrapWithPrfOrGrant` が `claimDeviceAccessKey` へフォールバックし、新 `accessKeyVersion` の署名付き Grant で開く。`validateRemoteBundle` / `assertRecoveryPaths` は `bundleVersion` と `passkeyAccess.keyVersion` 双方の巻き戻しを拒否し、`getDeviceGrant` / `unwrapVaultAccessKeyForDevice` は旧世代 Grant や失効端末を拒否する |

新しいマスターパスワードは12文字以上に加え、端末内の zxcvbn-ts（共通・英語辞書、キーボード配列、サービス名 `veylo`）でスコア3以上を要求します。新規作成と通常 / 復旧キーでの変更に適用し、既存の保管庫やバックアップの解除には適用しません。強度検査は推測容易な値を減らすための推定で、総当たり耐性を保証するものではありません。パスワードやそのハッシュを外部の照合サービスへ送信しません。

バックアップは鍵束、現行アイテム、添付のダイジェストを VMK で GCM 認証したマニフェスト付きです。個別暗号文の検証に加えて、アイテムの抜き取り・差し替えも検出します。検証完了前にローカルストアを書き換えません。古いバックアップは既存の新しいアイテムや鍵束を上書きしません。

並び順の `order` はタイトルや親IDと同じ暗号化Item本文に含め、サーバーやlocalStorageへ平文で保存しません。サイドバーの幅や自動ロック時間（5/15/30分）など非機密の表示・操作設定だけをlocalStorageに保持します。ページのドラッグデータは不透明なページIDのみで、タイトルや本文をDataTransferに追加しません。

ページURLは `/{workspaceId}/pages/{pageId}` で、両IDは `crypto.randomUUID()` で生成する公開可能な識別子です。IDは閲覧権限や秘密鍵として扱いません。URLにはタイトル・本文・鍵・招待トークンを含めず、ページを開くには保管庫の解除と既存のワークスペース権限が必要です。存在しないページと権限がないページは同じ案内を表示します。URLのIDはブラウザ履歴や配信サーバーから見えますが、外部サイトへは既存の `Referrer-Policy: no-referrer` により送信しません。

受信したページは HTTP の履歴・競合応答と WebSocket のいずれでも、GCM 認証と CRDT の本文・文書ID・削除状態の検証を済ませてから端末DBへ保存します。不正な更新は既存のページ・履歴・競合・同期カーソルへ反映せず、その同期を中断します。それ以前に受理した正常な更新は保持します。

共有ワークスペースの参加者は共通鍵を持ち、権限はワークスペース単位の「閲覧のみ」または「編集可」です。所有者が招待に設定した権限を参加登録時に引き継ぎ、参加後も所有者が変更できます。D1 はページ保存と再送、添付の登録時に、承認済みセッション・鍵世代とともに所有者または現行の編集権限を照合します。権限を下げると接続済みの WebSocket でも書き込みが拒否され、閲覧と同期の受信は続きます。GCM が確認するのは共通鍵の所持です。更新者の身元や書き込み権限の検証はサーバーの認可に依存します。

招待リンクのID・参加トークン・復号用の秘密はURLのフラグメントに含めます。HTTPのページ要求にはフラグメントが含まれず、アプリが読み取ると現在の履歴エントリから除去し、参加確認までメモリに保持します。保管庫を解除し、承認済み端末から参加を確認すると、既存の招待 API にIDとトークンをJSONで送ります。サーバーはトークンのハッシュと有効期限を照合し、参加登録と同じトランザクションで招待を消費します。鍵の復号と参加者用の再ラップはブラウザで行います。リンクは7日間有効で、転送やクリップボードなどで漏れると先に参加される可能性があります。

所有者の共有停止では、新しいランダムな共有鍵と暗号化した名前・所有者用の鍵ラップを生成し、鍵世代のCAS更新・他の全参加者の削除・未使用招待の削除を一つのD1トランザクションで確定します。新しい鍵は所有者だけに配布し、残したい参加者には新しい招待で再配布します。旧鍵は履歴・既存添付の復号用に保持しますが、新規書き込みには使えません。HTTPとWebSocketは現行世代のみを受け付け、DBの書き込み条件でも世代と参加資格を検査します。添付の公開用メタデータと招待の登録にも世代条件を適用し、共有停止との競合を拒否します。失効後の同期取得・添付取得・WebSocketの送信と配信は参加資格を再検証します。取得済みの平文・旧鍵・暗号文を回収することはできません。

承認済み端末のオフライン更新は、最新の鍵を解除した後に現行世代で再暗号化します。失効したワークスペースの未送信更新と鍵はローカルに保持し、送信対象から除きます。応答が失われた共有鍵の更新は、サーバーに保存した所有者用ラップから復旧できます。添付アップロードの応答消失時は既存の暗号文との一致を確認し、新規添付だけを再暗号化します。アップロードとD1登録の間に世代が変わった場合の未登録R2オブジェクトはAPIから取得できません。

## 認証と鍵権限

WebAuthn の challenge は256bit乱数相当のライブラリ生成値、5分、有効な purpose とユーザー / セッションに束縛してサーバーに保持。verify の前に DELETE RETURNING で一度だけ消費します。署名、RP ID、正確な Origin、user verification、credential counter を SimpleWebAuthn で検証。counter 更新も CAS で競合を検出します。

セッションと端末 Cookie は独立した256bit乱数です。DB には SHA-256 ハッシュだけを保存。HTTPS では `__Host-`、Secure、HttpOnly、SameSite=Strict、Path=/。セッションは7日、端末認識は1年です。`veylo_device` Cookie は同一ブラウザで複数アカウントを切り替えられるよう最大16アカウント分の独立した端末トークンを `.` 区切りで保持し、アクティブアカウントを先頭（index 0）に配置します。あるアカウントの端末を失効・拒否または整理しても他アカウントの端末トークンは巻き添え削除しません。localhost の HTTP 開発時だけ Secure / __Host 制約を外します。重要な鍵更新、端末操作、予備のパスキー登録は5分以内の Passkey 再認証を要求し、UI は実行時に再認証します。バックアップの書き出しと復元にはファイルの方式に対応するマスターパスワードまたは復旧キーが必要です。[認証・保管庫・復旧](AUTHENTICATION.md)

ローカル永続データはアカウント（およびローカル専用保管庫）ごとに独立した IndexedDB `veylo-account-<accountId>` へ分離され、ブラウザ全体で共有される `localStorage` レジストリ `veylo-accounts-v1` にはアカウント ID・種別・アクティブ状態・`pendingLogoutAccountId` など最小限の非機密メタデータだけを保持します。ログアウト時（`logout()`）は未保存編集を暗号化保存してから（失敗時は中止）サーバーセッションを終了し、メモリ上の復号鍵・`sealedVak`・`Y.Doc`・添付 Blob URL・Zustand/QueryCache を破棄して対象 DB を閉じますが、暗号化済みキャッシュ・outbox・履歴・同期カーソル・端末鍵は当該アカウントの IndexedDB 内に保持されます。オフラインや API 障害でサーバーログアウトを確認できない間は `pendingLogoutAccountId` を設定してフェイルクローズとし、旧セッションの復元や別アカウントへの切替を禁止します。同一ブラウザ内他アカウントのデータや端末鍵と混合することはなく、端末上の暗号化データを消去したい場合はアクティブアカウントのみを削除する「この端末のデータを削除」（`deleteLocalData()`）を提供します。

新しいブラウザは Passkey 認証後も `pending` となり、既存の `approved` 端末による承認または2要素復旧を完了するまで鍵束 / 同期 / 添付などの保護 API にアクセスできません。承認前にサーバーから受け取られる秘密は存在せず、クライアントは端末ごとの IndexedDB (`db.meta`) に生成した **非 extractable** な P-256 ECDSA（署名）+ ECDH（鍵交換）ペアを保持し、登録・ログイン・再認証・鍵共有取得・2要素復旧のたびにワンタイム challenge へ署名した `deviceProof` を検証します。

承認リンクにはアカウント ID、端末 ID、公開鍵のフィンガープリント、端末内の CSPRNG で生成した一回限りの32バイト乱数を含めます。承認済み端末は提示された公開鍵から `deviceBindingTranscript` に基づきフィンガープリントを再計算し、直接受け取ったリクエストと照合します。保管庫が解除され、パスキーによる再認証を終えると、一時 ECDH + HKDF-SHA-256 と AES-GCM で256ビットの VAK をラップし、`deviceGrantSignTranscript` に ECDSA 署名して送信します。D1 は端末の承認状態、対象のフィンガープリント、承認者のセッション、VAK 世代の条件下で状態と Grant を原子的に更新します。再照合を明示した承認リクエストでは、既に承認済みの端末の Grant を更新できます。Grant 取得には承認済みの再認証セッションと対象端末の `deviceProof` が必要です。

### DeviceKeyGrant の信頼連鎖とサーバー侵害時の保証範囲

この端末間 ECDH + ECDSA 鍵共有と Ed25519 復旧認証（正常な JavaScript 配信が前提、配信元の侵害自体は上記「脅威モデル」の対象外）について、侵害されたサーバー / 中間者に対する保証範囲は次のとおりです。

| 対象                                                     | API / D1 侵害時の扱い | 根拠と境界                                                                                                                                                                                       |
| -------------------------------------------------------- | --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 承認操作中の既存 VAK の機密性                            | **保護される**        | 承認端末は再計算した公開鍵フィンガープリントを、直接受け取った承認リクエストと照合してから VAK をラップする                                                                                      |
| 正当な `DeviceKeyGrant` の改ざん・再署名・転用・リプレイ | **検出される**        | `deviceGrantAAD` が `approverKind`・`approverSignPublicKey`・双方の端末 ID / 公開鍵・`userId`・`accessKeyVersion` を束縛し、受取側は `expectedAccessKeyVersion` と自己署名鍵のピン留めを検証する |
| 自己 `DeviceKeyGrant`（PRF / 復旧後の再ログイン）        | **検出される**        | `approverDeviceId === pair.deviceId` の自己 Grant では `approverSignPublicKey` をローカルの `pair.signPublicKey` と照合するため、サーバーによる偽鍵差し替えを拒否できる                          |
| 初期化済み端末（`db.bundle` 保存済み）での鍵束更新       | **保護される**        | `validateRemoteBundle` と `verifyLocalKeys` により、既存の保管庫 ID・復旧経路・暗号文復号と整合しない偽の `KeyBundle` への差し替えを拒否する                                                     |
| 初回ログイン直後の未初期化新端末への偽保管庫提示         | **検出される**        | 直接受け取った承認確認情報を、承認者鍵・署名付き Grant・鍵束と照合する。復旧では手元の復旧キーで鍵束を認証復号する                                                                               |
| VAK ローテーション時の承認済み端末一覧の差異             | **検出される**        | 確認済みの配布先集合と API の承認済み一覧が一致する場合に限り、ローカルの鍵で Grant を生成する。別端末で起きた未観測の失効の鮮度は保証範囲外                                                     |
| 可用性（承認拒否、Grant 隠蔽、DoS）                      | **保証対象外**        | サーバーは Grant の削除・未返却・端末失効を任意に起こせる。全端末や承認経路を失った場合は手元の復旧キーによるオフライン解除と暗号化バックアップを利用する                                        |

また、旧形式（`approverKind` / `approverSignPublicKey` を AAD に含まない既存の `device_key_grants` 行）は受取側の検証でフェイルクローズとなるため、更新後は該当端末を Passkey PRF または復旧キーで1度解除して自己 Grant を再保存してください。

全端末喪失などで承認済み端末が使えない場合、利用者は直近5分以内の Passkey 再認証を伴う `pending` セッション・新端末の `deviceProof`・および256bit復旧キーから HKDF 導出した Ed25519 秘密鍵による署名（`recoveryPublicKey` で検証）のすべてを提示して `/api/devices/recover/verify` により2要素復旧できます。復旧時には希望に応じて他端末・他セッション・他鍵共有を同一トランザクションで一括失効し、秘密の復旧キーや VAK の平文をサーバーへ送信することはありません。

失効は全保護エンドポイントおよび WebSocket で端末状態を確認し、その端末のセッションと `device_key_grants` を即座に削除します。承認済み端末が失効された場合、サーバーは `DeviceSocket` の即時通知・`ping` 応答（`status: "revoked"` / `1008 DEVICE_REVOKED`）および保護 API / `/api/me`（`401 DEVICE_REVOKED`）で単純なセッション期限切れ（`SESSION_EXPIRED`）と区別して通知し、正規クライアントはこれを検知すると `lockVault()` により復号済み保管庫を自動ロックしてメモリ上の鍵参照・`sealedVak`・`Y.Doc`・添付 Blob URL・平文 UI を破棄します（暗号化済みローカルデータと復旧キーによるオフライン解除は維持）。失効・拒否済み端末の Cookie で Passkey 再ログインを試みるとサーバーが旧端末 Cookie を無効化し、別の `pending` 端末を発行します（旧端末の `revoked`/`rejected` 状態は維持）。最後の承認済み端末の単独失効は DB 更新条件で拒否し、承認済み端末が0になる状態を防ぎます。Passkey の失効は最低1つの Passkey が残る限り許可され（PRF ラップが0個残存する場合も含む）、削除対象 credential で作成されたセッション（および移行前の `credential_id IS NULL` セッション）だけを終了し、他 Passkey のセッションや承認済み端末の信頼状態とは独立して動作します。

全セッションの終了は、承認済み端末と直近の Passkey 再認証を要求し、そのアカウントのセッションだけを削除します。端末承認や Passkey は保持するため再ログインできます。また、通常の「セッションを終了」「すべてのセッションを終了」や単純なセッション期限切れではローカル編集継続契約に従い保管庫を開いたままクラウドセッションのみ終了します（端末失効のみ保管庫をロック）。また、他者の共有ワークスペース招待リンクと自身の別端末ログインは UI（初回画面の「既存アカウントでログイン」および招待モーダル）と所有者検証（`ownerId === bundle.id` の拒否）で明確に分離しています。

### 端末鍵のトラストアンカー

[Issue #12](https://github.com/kenshiro41/veylo/issues/12) で設計し、[Issue #46](https://github.com/kenshiro41/veylo/issues/46) で実装した。前提は、API / D1 から独立した経路で利用者が両端末を照合でき、承認端末の保管庫とクライアントの実行環境が信頼できること。同一オリジンで任意の JavaScript を実行できる侵害は、この前提を破る。現行の保証範囲は上の表のとおり。

**初回承認。** 新端末の確認コード／リンク照合を維持し、新端末が発行した一回限りの乱数も承認要求に含める。承認端末は解除済みのローカル保管庫と自端末鍵を基に、用途・形式バージョン、アカウント ID、双方の端末 ID と鍵フィンガープリント、乱数、署名付き Grant のダイジェスト、VAK 世代、鍵束のバージョンとダイジェストを束縛した確認情報を生成する。ダイジェストの対象は一意に正規化して符号化する。新端末は承認端末から直接受け取った確認情報（承認端末の画面からコピーして受け渡す）を基準に、公開鍵からフィンガープリントを再計算し、Grant の署名と対象鍵束を照合してから VAK を取り出す。照合に成功した鍵束とピンは解除検証後に同じローカルトランザクションで保存し、自己 Grant の保存と同期はその後に行う。不一致や承認中の鍵更新があれば、新端末が新しい乱数を生成して照合を再試行できる。サーバー上で既に承認済みでも、ローカルの照合が済むまでは初回承認の手順を維持する。

通常の端末追加では、この照合を初回の PRF 解除や Grant フォールバックにも適用する。`approved`、Grant の応答に含まれる承認者鍵、自己署名は、サーバー外の信頼根拠を与えない。全端末を喪失した場合は、利用者が保持する復旧キーで鍵束をローカルで認証復号できた時点を復旧端末の信頼の起点とする。復旧 API の成功や応答中の `recoveryPublicKey` から他端末のピンを作らない。

**VAK ローテーション。** ピンは `(userId, deviceId)` ごとに署名・暗号化公開鍵を保持する。新規配布先・未照合の既存端末は、利用者が対象端末と直接照合して相互にピンを作る。ローテーション時は利用者がローカルで信頼済みの配布先を明示的に確認し、自端末の鍵はローカルの鍵ペアから取得する。サーバーが返す承認済み集合は照合に使う。未知・差し替え・重複・欠落・ローカルで失効済みの端末があれば、`createGrantsForDevices` に新 VAK を渡す前に中断し、端末状態の確認を促す。集合が一致した場合に限り、ピン留めした公開鍵で Grant を生成し、`/api/keys` の全承認済み端末分の検証と CAS を利用する。受取端末もローテーション元の署名鍵を自分のピンと照合する。失効済みのピンは失効状態を保持し、同じ端末 ID の再提示を拒否する。

**移行と保証範囲。** 既存の鍵束・ローカル暗号文と復旧経路を保持し、既存端末のピンは必要時に直接照合する。移行後に未照合の他端末からの Grant が必要なら、直接照合または復旧キーによる解除に案内する。ピンがない端末への Grant 配布は照合まで待つため、既存の別端末がオフラインの場合はローテーションを延期するか、利用者が失効を判断する。署名付き端末ディレクトリなら端末間で照合結果を共有できる一方、保護されたルート鍵の配布、更新権限と競合処理、最新状態を確認する独立経路が必要になる。どちらの方式でも、独立した最新状態の確認なしに、別端末で起きた未観測の失効や古い一覧の提示を検出できるとは限らない。サーバーによる配布の妨害や既存鍵で取得済みのデータは上記の脅威境界に従う。

**実装時の検証。** 初回承認は正規の 2 端末と復旧経路が成功し、帯域外確認の欠落・不一致、署名者の変更、別アカウントや別端末への転用、乱数の再使用、鍵束や世代の不一致を解除と同期の前に拒否することを確認する。配布時は自端末と照合済み端末が新世代を取得でき、追加・差し替え・重複・欠落・既知失効の端末を含む応答では Grant を送信しないことを確認する。旧端末の再ログイン、ローカルピンの消失、鍵更新の競合後の再試行でも、サーバー応答だけを根拠にピンを再作成しないことを確認する。

## XSS / CSRF / 分離

- React のエスケープと BlockNote の構造化データを使用し、機密データを `dangerouslySetInnerHTML` へ渡しません。BlockNote 内部の HTML 解析・アイコン生成が `innerHTML` を使用するため、Trusted Types の強制は未導入です。任意の文字列を許可する既定ポリシーも追加しません。
- 本番の静的シェルは生成時にインライン script の SHA-256 を `_headers` に記録し、self / hash / wasm-unsafe-eval を許可します。動的シェルはリクエスト単位の CSP nonce を使用。開発時の HMR に必要な eval 許可は localhost のみに限定。style の inline は Astryx / BlockNote に必要です。
- 外部スクリプトの許可は `https://challenges.cloudflare.com/turnstile/v0/api.js` に限定し、同ホストの別パスを許可しません。Turnstile の iframe は同ホストを許可します。許可したローダー自体は保管庫と同じページで実行されるため、Cloudflare も信頼対象です。ローダーやそのリダイレクト先が侵害された場合、CSP や非 extractable な CryptoKey では解除中の鍵の利用・平文の窃取を防げません。
- ビルドにはレビュー済みの `bun.lock` と `bun install --frozen-lockfile --ignore-scripts` を使います。固定バージョンと整合性ハッシュ、`bun audit` は既知の依存関係の確認に使い、依存パッケージ・ビルド環境・配信元の侵害に対する保証とは扱いません。これらの管理権限と配信内容のレビューも E2EE の信頼境界に含みます。
- img / media / worker は self とローカル Blob 等に限定。外部ファイル URL の自動読込みを拒否。HTML / SVG 添付の実行を禁止。
- 変更 API は正確な Origin、`X-Veylo-Request: 1`、JSON Content-Type を要求。CORS を開放しません。SameSite に加え、ヘッダー / Origin も検証します。
- Workspace の WebSocket は正確な Origin、HttpOnly セッション Cookie、承認済み端末、共有権限を照合します。履歴取得は読取認可と同じ D1 スナップショットで行います。ページ版の追記は、有効な端末セッション・所有者または editor・現行鍵世代・CAS を単一の D1 文で検証します。再送でも現在の書込認可を照合してから、対応する暗号文とイベントを返します。配信時は購読ページで絞った宛先を再認可し、60秒ごとの照合でもセッションと権限を確認します。Hibernation attachment にセッションのハッシュ・期限（`sessionExpiresAt`）とページIDを保持し、期限切れ・ログアウト・失効時は `1008 SESSION_EXPIRED` で切断します。各フレームにはサイズ制限とセッション単位の rate limit を適用します。Turnstile は未認証の登録・ログインおよび匿名 API 要求に適用し、有効な認証済みセッションの通常データ API・同期・WebSocket では再要求しません。
- 一覧用暗号文の AES-GCM AAD は Vault・ページID・鍵世代・削除状態を含みます。本文側では従来の CRDT 検証に加え、復号した一覧と本文の属性の一致を検証します。隔離した暗号文とその受領位置は、利用可能な本文や確認済みリビジョンと区別して永続化します。
- HSTS（HTTPS 本番）、nosniff、no-referrer、frame-ancestors none、object-src none、base-uri none。API は no-store。API / WebSocket のエラー・同期ログおよびフロントエンドの PostHog 例外監視は、固定の許可リストコード・操作名・アプリバージョン・環境・ランダムな相関ID・安全なバンドル内スタック位置情報だけを記録し、任意の `error.message` / 生スタック / `cause`、SQL と引数、Cookie / token / ユーザー・ページ・セッションID / 暗号文 / 平文メモは送信・出力しません。Wrangler の `observability.redact_query_string: true` によりトレース・ログから URL クエリも除去します。フロントエンド例外監視では Session Replay・Autocapture・Person Profile・永続ストレージを無効化します。[監視と障害追跡](OBSERVABILITY.md)
- 認証系20件 / 分、その他 API 300件 / 分の Cloudflare rate limit。binding がない場合は fail closed。Cloudflare の実 IP ヘッダーをキーにします。
- 全入力を Valibot で検証し、Repository のクエリに所有者を含めます。R2 は所有者の名前空間に固定。Drizzle のバインドパラメータを使用します。
- 本番は事前生成した公開シェルを静的配信します。開発時 / 事前生成時の SSR も公開シェルだけ。CSP nonce を除き秘密情報を router context / hydration payload に含めません。暗号ライブラリの KDF / 復号はクライアントモジュールに限定。Server Functions で平文を扱いません。

### XSS 発生時の暗号鍵悪用経路と防御境界

Issue #9 の監査に基づき、DOM 描画経路・CSP / Trusted Types・非 extractable `DeviceKeyPair` および `sealedVak` の悪用境界を次のとおり管理します。

1. **未信頼入力から DOM への到達経路**:
   - React コンポーネントは標準テキストエスケープのみを使用し、`apps/`・`packages/` 内に `dangerouslySetInnerHTML`・`innerHTML`・`outerHTML`・`insertAdjacentHTML`・`document.write`・`eval`・`new Function` は存在しません。
   - `@blocknote/core` の HTML ペースト解析は独立した不活性ドキュメント（`document.implementation.createHTMLDocument`）上で行われ、リンクは `isValidLink`（危険スキームを空文字へ変換）および `@blocknote/react` の `sanitizeUrl`（`javascript:` を `#` へ変換）で制限されます。
   - 添付ファイルは `VaultAttachments.attachmentUrl` が `^veylo-file:[0-9a-f-]{36}$` のみを許可し、復号バイト列の先頭マジックバイトから判定した画像 MIME（`image/png`・`image/jpeg`・`image/gif`・`image/webp`）または `application/octet-stream` として Blob URL を生成するため、`text/html` や `image/svg+xml` として実行されません。Notion インポートも危険な URI スキーム除去・外部メディアのリンク化・`.svg`/`.html` の `file` ブロック強制を行います。
   - ルート・ハッシュリンクは `usePageLinks`（`idSchema` と `^#(page|file)=[UUID]$`）および `useAppLink` / `parseWorkspaceInvitation` で厳格検証し、フラグメントは `history.replaceState` で即座に除去します。`_workspace.tsx` は `ssr: false` であり、hydration payload に秘密情報は含まれません。
2. **CSP / Trusted Types の現状と制約**:
   - 静的シェル（`apps/web/pwa.ts`）はインラインスクリプトの SHA-256 ハッシュ、動的シェル（`apps/web/src/server.ts`）はリクエスト単位の 192bit nonce を使用し、本番では `'unsafe-inline'`・`'unsafe-eval'` を許可しません（WASM Argon2id 用 `'wasm-unsafe-eval'` のみ許可）。外部スクリプトは `https://challenges.cloudflare.com/turnstile/v0/api.js` の単一パスに固定し、`object-src 'none'`・`base-uri 'none'`・`frame-ancestors 'none'`・`form-action 'self'` を設定しています。API 応答には `default-src 'none'; frame-ancestors 'none'` を付与します。
   - Trusted Types の強制（`require-trusted-types-for 'script'`）は、`@blocknote/core`・`@blocknote/react` 内部の `innerHTML` / `dangerouslySetInnerHTML` および Turnstile の動的 `script.src` 代入が未対応であるため未導入です。任意文字列を素通しする既定ポリシーはセキュリティ効果がなく安全上の誤認を招くため追加しません。
3. **非 extractable `DeviceKeyPair`・`sealedVak` の悪用経路と緩和策**:
   - `extractable: false` は鍵の平文エクスポートを防ぐものであり、同一オリジン上で実行中の悪意ある JavaScript による Web Crypto API 呼び出し（復号・署名）自体は防ぎません。保管庫の**解除中**または直近5分以内の Passkey 再認証済みセッション中に XSS が発火した場合は、同一オリジン JS による `VAK` / VMK / 平文および `sealedVak` の利用が成立します（脅威モデル対象外）。
   - 保管庫の**ロック時**（`lockVault`）は `runtime.keys`・`runtime.sealedVak`・`pendingPasskey`・`Y.Doc`・添付 Blob URL を即時破棄し、さらに `/api/devices/grant/options` および `/api/devices/grant/claim` が直近5分以内の Passkey 再認証（`recent(c)` + D1 `accounts(c, true)`）を必須化しています。これにより、ロック後に再認証期限（5分）を過ぎたブラウザ上で同一オリジン JS が実行されても、IndexedDB 内の非 extractable `DeviceKeyPair` と 7日間の認証済みセッション Cookie を組み合わせてサーバーから `DeviceKeyGrant` を取得・`VAK` を無認証復元する経路を遮断しています。また、`addPasskeyWrapWithAccessKey`・`unwrapWithPrfOrGrant`・`resolveVakForSpare` を含む鍵一時バッファは失敗経路を含めて使用後にゼロ化します。

## Notionインポート

NotionのMarkdown & CSVエクスポートは信頼しない入力としてブラウザ内で処理します。ZIPの絶対パス、親ディレクトリーへの移動、正規化後の重複パスを拒否し、再帰の深さ・エントリー数・入力サイズ・宣言された展開サイズ・実際に展開された累計サイズを制限します。Markdown / CSVの大きさ、CSVの列・セル数、取り込みページ・添付数と、既存の暗号文サイズ上限も検証します。

元のZIP・Markdown・CSVはサーバーや永続ストアへ平文で送信・保存しません。プレビューはメモリ上だけで、既存のクライアント暗号処理で全件を暗号化した後に一括保存します。エラー時は添付や同期キューを含めてロールバックします。HTMLを実行する表示は追加せず、危険なURLスキームは取り除き、外部メディアは自動取得せずリンクへ変換します。SVG / HTML添付は画像として表示せず、通常のファイルとして扱います。

元のNotionエクスポート自体は平文のファイルであり、Veylo内の暗号化はユーザーのディスク上の元ファイルを変更・暗号化しません。

## リプレイ / 巻き戻し

使い捨て WebAuthn challenge、永続 mutation ID、ID 再利用の内容比較、CAS、単調な同期カーソル、確認済み revision / バージョンの対応、鍵束 CAS とクライアントの既知バージョンで検出します。サーバーは tombstone を保持し、単に行を消しません。

更新・履歴・イベントはサーバーの同一トランザクションで保存してから ACK を返します。応答を失った場合は同じ mutation ID で再送し、イベントを重複作成しません。CRDT の重複・逆順での収束と、サーバー履歴の鮮度は別に検証します。未送信編集との競合は受理済みの最新バージョンを保持し、古いイベントで上書きしません。HTTP の競合応答にも既知 revision の再送検知を適用します。

端末が ACK または更新で確認した最大カーソル（`sync-head:<vaultId>`）は保管庫ごとにローカル DB へ単調保存します。ACK の記録は送信待ちの削除・版番号の更新と同一トランザクションで行い、HTTP の全同期取得（`pullChanges`）で確認済み位置に達しない履歴が返った場合はカーソルを進めず失敗させます。選択購読 WebSocket（`VaultStream`）も単調な `navigation-cursor:<vaultId>` と一覧 `previous` 連鎖・ページ版 `version` の連続性を検証し、欠落時は間の履歴を飛ばさず WS `read` または HTTP ストリームで追いつきます（旧 WS ヒントは HTTP 取得を起動）。個人保管庫と共有ワークスペースの確認位置は分離します。なお AES-GCM / AAD が認証するのは各アイテム・一覧・添付の属性（`vaultId`・`id`・`revisionId`・`keyVersion`・`updatedAt`・`deleted` 等）に限られ、サーバー採番の `version`・`cursor`、履歴連鎖、保管庫全体のアイテム集合は束縛しません。

初めて使う端末やローカル DB を消去した端末には信頼済みの履歴チェックポイントがありません。確認位置は取得履歴の末尾の巻き戻しを検知するもので、履歴全体の完全性を証明しません。カーソルは他の利用者・保管庫と共通のサーバー採番であり、数値の飛びだけでは欠落と判断できません。悪意あるサーバーが未見の更新や途中のイベントを隠すこと、確認位置以上の古い暗号文を整合したメタデータで提示すること、将来のバージョンやカーソルを偽装することは完全には検証できません。

初回端末における悪意あるサーバーからの履歴鮮度・網羅性・非欠落の保証は**意図的な保証範囲外**とし、[Issue #21](https://github.com/kenshiro41/veylo/issues/21) の評価により署名付きチェックポイント・透明性ログ・端末間履歴照合は不採用としました。署名付きチェックポイント単独では初回端末への古いチェックポイント提示（凍結・巻き戻し）を防げず独立した外部証人が必要になること、外部ログは単一 Cloudflare Worker + D1/R2 構成に反すること、リビジョン間のハッシュ連鎖は単体自己完結スナップショット（[ARCHITECTURE.md](ARCHITECTURE.md)）・複数端末/共有のオフライン同時編集・D1 履歴回収（[Issue #17](https://github.com/kenshiro41/veylo/issues/17)）と衝突するためです。VAK・鍵配布の機密性を扱う [Issue #12](https://github.com/kenshiro41/veylo/issues/12) と異なり、本件は鮮度・可用性の境界であり、仕様明示とマニフェスト認証付き暗号化バックアップ（`createBackup` / `verifyBackup`）の保持・案内で対応します。再評価は、利用者保持のバックアップに依存せず初回端末の履歴鮮度を製品要件へ含める場合に限り、配信 JS の独立した完全性境界および外部証人または帯域外状態ダイジェスト照合と併せて検討します。

## 過去のセキュリティ監査と未解決事項の管理

2026-11-17時点の監査結果（SA-01〜SA-05）は[旧監査報告（固定コミット）](https://github.com/kenshiro41/veylo/blob/c9ca579266c958dcc8a28c8bd10702d1aaedbefb/docs/SECURITY_AUDIT.md)に保存されています。これは**当時のコード・検証条件に対する報告**であり、現行版に未修正の欠陥がすべて残るという意味ではありません。SA-01（認可失効競合）、SA-02（不正GCM同期復旧）、SA-03（userHandle照合）、SA-05（未認証添付キャッシュの検証・隔離・復旧）には現在のコードに回帰テスト・検証経路があります。最新の成否はテストを再実行して判定します。

現行の未完了作業はGitHub Issuesを正本とします。特に[SA-04：保存・回収予算 #17](https://github.com/kenshiro41/veylo/issues/17)を参照してください。本番/実機/災害復旧の検証は[#18](https://github.com/kenshiro41/veylo/issues/18)、端末鍵の照合は[#46](https://github.com/kenshiro41/veylo/issues/46)を参照してください。これらは自動的に本番の安全性を保証するものではありません。CRDT 入力のテスト範囲は[品質検証と実行記録](VERIFICATION.md#テストの役割とツール選定)に記載します。

## 検証と運用

Web Crypto / Argon2id / ラップ / master change / recovery / rotation / 改ざん / backup を Vitest + Chromium で実行。実 IndexedDB を使った同期、応答消失後の再試行、送信中の編集、競合、カーソルと revision replay を検証します。Playwright は仮想認証器を使用して端末承認 / 失効・認可・CSRF・UI と、本番 PWA のオフライン再読み込みを検証します。

`bun audit` は実行日時点の既知アドバイザリの確認で、未知の脆弱性や暗号設計の安全性の証明ではありません。Drizzle Kit の古い間接 esbuild は修正版0.28.2へ統一しています。実機 Passkey、複数ブラウザ、低メモリ端末、Cloudflare 本番設定の検証と独立レビューは公開前に別途必要です。

旧パスワード管理機能の鍵と暗号文は、既存バックアップの復旧に限って互換性を保持します。旧 Vault を削除・再解釈したり、旧アイテムをメモとして表示したりしません。マスターパスワード変更時には旧 Vault の鍵も再ラップし、既存の暗号文を復旧できる状態を保ちます。

# セキュリティ設計

Veylo の脅威モデル、暗号形式 v1、鍵ローテーション、認証・端末鍵トラストアンカー、XSS / CSRF 防御、リプレイ / 巻き戻し対策、および保証範囲の正本です。操作手順と端末承認フローは [AUTHENTICATION.md](AUTHENTICATION.md)、監視・サニタイズは [OBSERVABILITY.md](OBSERVABILITY.md) を参照してください。

## 脅威モデル

- **保護対象**: サーバー・R2・D1・ローカル永続ストアの内容を取得しても、本文の復号には保管庫で設定したパスキーの PRF（または承認済み端末鍵共有）、あるいは復旧キーが必要です。
- **サーバーから見える情報**: 暗号文、ラップ済み鍵、Passkey 公開鍵、同期・認証メタデータ。ID、Vault 種別、サイズ、更新日時、削除状態、端末情報、アクセス頻度は秘匿対象外です。
- **保護対象外**: 解除中の同一オリジン JavaScript、侵害されたブラウザ・拡張機能・OS、メモリや画面を読める攻撃者。悪意あるアプリ配信サーバーによる新しい JavaScript の配布も Web アプリの E2EE 自体では防げません。

## 暗号形式 v1

| 用途           | 方式                                                                                                |
| -------------- | --------------------------------------------------------------------------------------------------- |
| VAK            | 保管庫単位の CSPRNG 256-bit 鍵（現行・過去 VMK をラップ。PRF HKDF / 復旧キー / Grant で保護）       |
| Passkey / KEK  | WebAuthn PRF 32 bytes から用途別 info 付きの HKDF-SHA-256 で AES-256-GCM ラップ鍵を導出             |
| VMK            | `notes` Vault 用に CSPRNG で生成した 32 bytes                                                       |
| Item Key       | リビジョンごとに新しく生成する 32 bytes                                                             |
| 暗号 / ラップ  | AES-256-GCM、IV 12 bytes、tag 128 bits、用途別 AAD                                                  |
| 復旧キー       | CSPRNG 32 bytes、base64url。独立した鍵で VAK（および旧データの VMK）をラップ                        |
| 旧形式読み込み | 旧 `kdf !== null` 保管庫・バックアップは 256-bit 復旧キー経由の一度きりの移行・復元でのみ読み込み可 |

### エンベロープ・AAD・圧縮・メモリ管理

- **暗号 envelope**: `{v:1, iv, data}`（`data` は GCM tag を含む）。IV は毎回新しく生成し、ラップと本文を別の用途へ束縛します。
- **AAD**: JSON 配列で順序を固定し、`veylo` / 形式バージョン / 用途 / Vault・Item ID / revision / 鍵バージョン / 更新日時 / tombstone を結合します。VMK ラップでは鍵束 ID・Vault ID・バージョン・`master` / `recovery` を結合します。
- **圧縮**: Item 本文は 256 bytes 以上かつ縮小する場合のみ暗号化前に `[0x00, 0x01]` フレーミングで bounded deflate 圧縮します。復号時は AES-GCM タグと AAD の検証成功後に限定して上限 4 MiB のストリーミング展開（`MAX_ITEM_PLAINTEXT_BYTES`、超過・破損時は `SyntaxError` で拒否し平文バッファをゼロ化）を行います。脅威モデル上暗号文長は秘匿対象外であり、圧縮対象は単一ページの暗号化アイテム内かつ信頼された利用者 / 同一保管庫入力のみに限定して攻撃者間の圧縮オラクル（選択平文と同居秘密の混在）を避けます。
- **メモリ上の鍵**: VMK と VAK 用一時封印鍵はエクスポート不可（`extractable: false`）な `CryptoKey` として保持します。raw key・生 PRF の一時 `Uint8Array` は失敗経路を含めて使用後にゼロ化し、ロック時に参照・`sealedVak`・復号済み UI を破棄します（JavaScript の文字列や GC に対する確実なメモリ消去は保証できません）。
- **VMK ローテーションと過去鍵保持**: VMK ローテーションは新 VAK と新 VMK を生成して現行メモ Vault の全アイテムを再暗号化します。過去 VMK は暗号化履歴・既存添付・オフライン端末のために保持します。個人保管庫は旧形式の履歴上限で認証付きセグメントへ移行します。現行の独立 VMK は退役鍵を開き、セグメント内の認証済み参照を過去方向にたどれます。[鍵世代と長期履歴](KEY_HISTORY_DESIGN.md)

### 鍵ローテーションの実装経路とデータの鍵依存関係

他端末の失効または他端末を一括失効する 2 要素復旧の後、同じアカウントと端末で保管庫を開くと鍵更新の案内を表示します（案内はページを開いている間のみ保持）。利用者が個人保管庫の更新を確定すると VAK と個人 VMK の世代が進み、その後所有するワークスペースで共有停止を伴う鍵更新を選べます。共有の新しい VMK は更新済み個人 VMK でラップするため、旧個人 VMK ではラップを解除できません（参加先の共有鍵更新は各ワークスペースの所有者が実施）。

現行コードのローテーション経路は、方式と対象スコープごとに次の 3 経路です。

1. **同期保管庫（`passkeyAccess`）の VAK + 個人 `notes` VMK ローテーション**
   - **UI → クライアント**: `RotationSettings`（`apps/web/src/ui/settings/rotation-settings.client.tsx`）→ `VaultLifecycle.rotate` → `VaultRotation.publishSyncedRotation`（`apps/web/src/application/lifecycle/vault-rotation.client.ts`）→ `rotateVaultWithNewAccessKey` / `rewrapVaults`（`packages/crypto/src/vault-access.ts`, `vault-helpers.ts`）。実行前に進行中の `syncDone` と `writes` を待機し、`requireKeyChangeCloud`（`passkeyAccess` 保管庫のオフライン単独実行を拒否）と `assertPasskey(true)` で再認証します。`rotateVaultWithNewAccessKey` は新しい 256-bit `VAK`（`passkeyAccess.keyVersion + 1`）と新しい個人 `notes` `VMK`（`vault.keyVersion + 1`）を同時に生成し、現行・`previous` を含む全 Vault の `master` ラップを新 `VAK` で再ラップします（`recovery` ラップは不変のまま `preservesRecoveryKeys` で保護）。現在の認証器に PRF があればその 1 件のみを新 `credentials` へ残し、`unlockWithAccessKey` で復号可能性を事前検証した後、`createGrantsForDevices`（`apps/web/src/application/devices/device-identity.client.ts`）で全 `approved` 端末向けの新世代署名付き `DeviceKeyGrant` を生成して `POST /api/keys` へ送信します。
   - **サーバー → D1**: `POST /api/keys`（`apps/api/src/account/account-routes.ts`）は `bundleVersion` CAS、`validKeyBundleTransition`（復旧ラップと鍵履歴の保持、個人 VMK の現行維持または 1 世代前進、既に VAK を持つ保管庫で VMK を進めるときの VAK の 1 世代前進）、`validateNextAccessKeyUpdate`（`nextAccessKeyVersion === currentAkv + 1`）、および全鍵登録済み `approved` 端末の署名付き Grant を検証します。`D1AccountRepository.updateKeys`（`packages/db/src/accounts.ts`）の単一 D1 バッチで `users.bundle` / `bundle_version` / `access_key_version` 更新・新 Grant の upsert・旧世代 Grant 削除を確定し、`users_key_generation_guard`（`0013_key_generation_guard.sql`）で個人 VMK と VAK の前進を確定時に検証し、`users_key_projection`（`0010_key_projection_guard.sql`）で `vaults.key_version`（`kind != 'workspace'`）と `vault_keys` を同期更新します。API / D1 は `VAK` のみの更新（`n.keyVersion === v.keyVersion` かつ `nextAccessKeyVersion === currentAkv + 1`）も許容しますが、現行クライアントの `rotate` は常に `VAK` と個人 `notes` `VMK` を一括更新します。
2. **ローカル保管庫（Passkey-First）の VAK + 個人 `notes` VMK ローテーション**
   - `VaultRotation`（`apps/web/src/application/lifecycle/vault-rotation.client.ts`）が復旧キー確認と必要に応じたローカル PRF パスキー確認のうえ `rotateVaultWithNewAccessKey` を実行し、新 `VAK` と新個人 `notes` `VMK` を生成して暗号文・鍵束・`LocalPasskeyRecord` を更新します（サーバー API は呼び出しません）。
3. **共有ワークスペース鍵のローテーション**
   - `VaultWorkspaces.stopSharing`（`apps/web/src/application/workspaces/vault-workspaces.client.ts`）→ `rotateWorkspace`（`packages/crypto/src/workspaces.ts`）→ `POST /api/workspaces/:id/stop-sharing`（`apps/api/src/workspaces/workspaces-routes.ts`, `packages/db/src/vaults.ts`）。新鍵を既存連結配列へ追記して `workspace.keyVersion + 1` とし、所有者の現行個人 `notes` `VMK`（`wrapWorkspaceKey`）で再ラップします。

| データ種別                                                                           | 暗号化・ラップ鍵（AAD 束縛）                                                    | ローテーション時の扱いと整合性保証                                                                                                                                                                                                                                                                                                                                                                                        |
| ------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 個人ノート現行本文・一覧（`db.items` / D1 `sync_events` / `navigation`）             | 現行個人 `notes` `VMK`（`vaultId`, `keyVersion`）                               | `rotate()` 内で全対象行を復号・`itemSchema` 検証・新 `keyVersion` で再暗号化し `db.save` でキュー投入。別端末の旧 `keyVersion` 書き込みは `D1ItemRepository.push` / `pushPage` が `422 KEY_REFRESH_REQUIRED` で拒否し、クライアントは `connectKeys` → 再解除後に `upgradeQueuedItems` で再暗号化して再送する                                                                                                              |
| 変更履歴・競合スナップショット（`db.revisions` / D1 `sync_events` / `db.conflicts`） | 作成当時の `VMK`（`vault.previous` で保持）                                     | 再暗号化しない。`unlockWithKey` が `[...vault.previous, vault]` を `${vaultId}:${keyVersion}` で `Unlocked` Map へ展開し、`itemKey` が履歴・競合双方の世代を引く                                                                                                                                                                                                                                                          |
| 未送信オフライン編集（`db.queue`）                                                   | 編集時点の `VMK`                                                                | ローテーション端末では `rotate()` の再暗号化で新世代へ置換。他端末・`saveKeyBundle` 失敗復帰時の旧世代キューは再解除後の `prepareWrites` → `upgradeQueuedItems` が `itemKey` で復号し現行世代へ再暗号化してから同期する                                                                                                                                                                                                   |
| 添付ファイル（`db.attachments` / D1 `attachments` / R2）                             | 作成・登録当時の `VMK`（`vaultId`, `keyVersion`）                               | 登録済み（`uploaded: 1`）は R2 上で不変のまま過去 `VMK` で復号可能。未登録（`uploaded: 0`）は `syncOpenVault` が添付のみの保管庫も走査し、`uploadPendingAttachment` がサーバー既存確認（404 時のみ現行 `VMK` へ再暗号化）のうえ `PUT /api/files/:id` を行う。旧世代での新規 `PUT` は API・D1 とも `422` / 0 行で拒否する                                                                                                  |
| 共有ワークスペース `access`・個人ワークスペースカスタム名（`workspaces`）            | 作成・変更時点の個人 `notes` `VMK`（`access.keyVersion`）およびワークスペース鍵 | `workspace.access` はラップ時の個人 `keyVersion` を保持し、`workspaceKeyBytes` が `itemKey` で過去個人 `VMK` も引けるため再ラップ不要。個人ワークスペース名も `decryptWorkspaceName` が `vault.previous` を遡って復号する                                                                                                                                                                                                 |
| アカウント表示名（`users.encrypted_display_name`）                                   | 作成・変更時点の個人 `notes` `VMK`（AAD に `userId` を束縛）                    | `decryptAccountDisplayName` が現行・`vault.previous` の個人 `VMK` を遡って復号するためローテーション後も維持。D1 や `localStorage` に平文を保持せず、WebAuthn 登録オプション生成および `signalCurrentUserDetails` 実行時のみパスキー提供者向けに表示名を渡す（認証・認可・アカウント同一性の判定には利用しない）                                                                                                          |
| 暗号化バックアップ（`createBackup` / `verifyBackup`）                                | `bundle`（現行・過去 `VMK`）+ マニフェスト（現行個人 `notes` `VMK`）            | 混合世代の `items`・`attachments`・共有 `workspaces` を含めて検証・復元可能。`verifyLocalKeys` が `items` / `revisions` / `queue` / `conflicts` / `attachments` / 共有 `workspaces` の全世代鍵を事前検証する                                                                                                                                                                                                              |
| `passkeyAccess` / `device_key_grants`                                                | 256-bit `VAK`（`accessKeyVersion`）を復旧鍵 / PRF / ECDH Grant で保護           | 他端末が `connect("login")` で新 `passkeyAccess` から外れた PRF パスキーを使った場合も `unwrapWithPrfOrGrant` が `claimDeviceAccessKey` へフォールバックし、新 `accessKeyVersion` の署名付き Grant で開く。`validateRemoteBundle` / `assertRecoveryPaths` は `bundleVersion` と `passkeyAccess.keyVersion` 双方の巻き戻しを拒否し、`getDeviceGrant` / `unwrapVaultAccessKeyForDevice` は旧世代 Grant や失効端末を拒否する |

### 復旧起点の更新と侵害記録

通常の鍵更新では復旧起点を維持する。開発環境での明示的な再発行では `passkeyAccess.recoveryVersion`（未指定は 1）を 1 進め、独立に生成した VAK・個人 VMK とともに更新する。復旧用 VAK ラップの AAD に新世代を含める。現行・過去・退役 Vault の復旧ラップを置換し、分割履歴の世代集合と参照を維持する。保管確認と新キーによる復号検証後、ローカルでは鍵束とローカル認証器記録を同一トランザクションで保存する。

同期では承認済み端末・直近の再認証・ローカルピンとの全数照合に加え、アカウント、端末、基準版、正規化した次の鍵束と新しい復旧認証公開鍵に対する新旧復旧署名と端末証明を要求する。D1 は旧公開鍵・基準版・認可・配布先を確定時に照合し、鍵束・全 Grant・旧 challenge の廃棄を一括確定する。応答喪失後は既存の pendingRotation と fence で正本を再取得する。旧キーによる過去のバックアップや暗号文の復号には遡及しない。

侵害として記録した場合だけ、個人の必要復旧世代と共有先ごとの必要鍵世代を保存する。個人更新の確定時に共有先の必要世代を再設定する。未同期編集や他アカウントの可用性を守るため、侵害申告だけで一括書込禁止にはしない。従来の世代フェンスと共有先の送信保留を維持する。管理画面が確認できるのは現行の承認済み端末への配布記録と署名済み共有更新の反映までであり、各端末の実受領や既取得データの消去、悪意あるサーバーが隠した変更は保証できない。再発行と侵害記録は開発 UI と API の `RECOVERY_MANAGEMENT=review` に限定し、実機・独立レビューを公開条件とする。

### バックアップ・URL・共有ワークスペースの保護

個別失効と本人脱退は [Issue #218 の設計レビュー案](WORKSPACE_MEMBERSHIP_DESIGN.md) を参照してください。

- **バックアップ認証**: 鍵束・現行アイテム・添付・未送信ページの revision ID と baseVersion のダイジェストを VMK で GCM 認証したマニフェストを付与し、個別暗号文の検証に加えてアイテムの抜き取り・差し替えを検出します。検証完了前にローカルストアを書き換えず、古いバックアップが既存の新しいアイテムや鍵束を上書きしません。現行の確定済みページの版番号と、未送信ページに対応する最新の確認済みスナップショットがあればその暗号文・版番号もマニフェストの認証対象に含めます。復元時は確定済みの版を保持し、同じ mutation の再送は確認済み版と一致する ACK を受理します。元の版が不明な旧バックアップでは暗号文と mutation ID が一致する再送を受理し、初めて確認した版を記録します。未送信 revision の作成時の基準版は再基準化後も保持し、それ以前の版として確定する応答を拒否します。未送信ページは閲覧権限・失効状態でも outbox に基準版とともに復元し、再編集・再暗号化・履歴順序で基準版を保持します。受信済み版とは区別し、閲覧中は受信済みまたは認証済みバックアップから復元した確定版を表示します。基準版より新しい確定版との競合は既存の競合解決を経て書き込み権限回復後に送信します。認証済みだが本文が不正な版の隔離では、未送信の基準版を巻き戻さず、新しい破損版の修復に必要な場合のみ基準版と未送信履歴を進めます。未送信情報を持たない旧形式では編集待ちと確定版を識別できないため、書き込み可能な保管庫のページのみ outbox に復元します。
- **並び順と UI 設定**: `order` はタイトルや親 ID と同じ暗号化 Item 本文へ含め、サーバーや `localStorage` へ平文保存しません。`localStorage` にはサイドバー幅や自動ロック時間（5 / 15 / 30 分）などの非機密設定のみ保持します。ドラッグデータは不透明なページ ID のみとし、タイトルや本文を `DataTransfer` へ入れません。
- **ページ URL**: `/{workspaceId}/pages/{pageId}` の両 ID は `crypto.randomUUID()` で生成する公開可能な識別子であり、閲覧権限や秘密鍵として扱いません。URL にはタイトル・本文・鍵・招待トークンを含めず、閲覧には保管庫解除とワークスペース権限が必要です。存在しないページと権限がないページは同じ案内を表示します。URL の ID はブラウザ履歴や配信サーバーから見えますが、`Referrer-Policy: no-referrer` により外部サイトへは送信しません。
- **受信ページ検証**: HTTP の履歴・競合応答および WebSocket のいずれでも、GCM 認証と CRDT の本文・文書 ID・削除状態の検証を完了してから端末 DB へ保存します。不正な更新は既存のページ・履歴・競合・同期カーソルへ反映せず同期を中断し、それ以前に受理した正常な更新を保持します。
- **共有ワークスペースの認可・招待・共有停止**:
  - 参加者は共通鍵を持ち、権限はワークスペース単位の「閲覧のみ」または「編集可」です。D1 はページ保存・再送・添付登録時に承認済みセッション・鍵世代・所有者または現行の編集権限を照合します。権限を下げると接続済み WebSocket でも書き込みを拒否し、閲覧と同期受信のみ継続します。GCM が確認するのは共通鍵の所持であり、更新者の身元や書き込み権限の検証はサーバー認可に依存します。
  - 招待リンクの ID・参加トークン・復号用秘密は URL フラグメントに含めます。HTTP 要求には含まれず、アプリ読み取り時に現在の履歴エントリから除去して参加確認までメモリ保持します。参加確認時は ID とトークンを JSON で送信し、サーバーがトークンハッシュと有効期限を照合して参加登録と同一トランザクションで招待を消費します。鍵復号と参加者用再ラップはブラウザで行います。リンクは 7 日間有効で、転送やクリップボード経由の漏洩で先に参加されるリスクがあります。
  - 所有者の共有停止では、新共有鍵・暗号化名・所有者用鍵ラップを生成し、鍵世代 CAS 更新・他全参加者削除・未使用招待削除を単一 D1 トランザクションで確定します。旧鍵は履歴・既存添付復号用に保持しますが新規書き込みには使えません。HTTP・WebSocket・添付メタデータ・招待登録のすべてに世代と参加資格条件を適用し、共有停止との競合や失効後のアクセスを拒否します（取得済み平文・旧鍵・暗号文の回収は不可）。
  - 本人の脱退（未公開。開発レビュー環境で有効。旧 PWA の再参加と旧ページルームの移行を実環境で確認するまで本番 API は 404）では、D1 の確定時に承認済み端末・直近のパスキー再認証・参加 ID を照合し、参加資格と未使用招待を削除して鍵更新待ちに移します。更新待ちのワークスペースは、所有者を含め同期書き込み・添付登録・名称変更・招待を拒否します。現行の共有停止による次世代の保存が更新待ちを解除します。残存メンバーは既存データの閲覧と端末内の編集を継続できます。
  - 失効した参加者の暗号化済みキャッシュと未送信データを端末に保持します。保持済みの共有鍵は、端末にある履歴・未送信データの検証と暗号化バックアップに利用します。再参加端末の旧世代の未送信ページ・添付は自動送信を保留します。旧クライアントの再参加と旧ページ単位 WebSocket の移行条件は、[#218](https://github.com/kenshiro41/veylo/issues/218) で検証します。
  - 作成・参加・共有停止で新しい共有鍵ラップを保存するときは、承認済みセッションの個人 `notes` VMK が D1 の現行世代と一致する必要があります。参加時はプレビューした共有鍵世代も照合し、参加者レコードが確定した場合に招待を消費します。参加と名称変更には書き込み元の鍵世代の指定が必要です。省略したクライアントには再読み込みを要求します。名称変更時は所有者と現行の個人または共有 VMK 世代を D1 の保存条件に含めます。保存済みのラップは、そのラップに記録された個人 VMK 世代で復号します。長期履歴と容量の設計は [鍵世代と長期履歴](KEY_HISTORY_DESIGN.md) を参照してください。
  - 承認済み端末のオフライン更新は最新鍵を解除後に現行世代で再暗号化します。失効したワークスペースの未送信更新と鍵はローカルに保持し送信対象から除外します。応答喪失した共有鍵更新はサーバー保存の所有者用ラップから復旧できます。添付アップロードの応答消失時は既存暗号文との一致を確認し、新規添付のみ再暗号化します（アップロードと D1 登録の間に世代が変わった未登録 R2 オブジェクトは API から取得不可）。

### レビュー環境の端末別共有鍵配布

[#218 の設計レビュー](https://github.com/kenshiro41/veylo/pull/256) に基づき、端末別配布は開発・テストのレビュー環境で検証する。所有者は別経路で照合した端末の署名鍵と暗号化鍵から指紋を再計算する。受領端末は、既に照合した所有者の端末が署名した配布だけを受理する。配布から復元した鍵はアカウント別のローカルストアに暗号化して保存する。サーバーに保存する新世代の鍵は端末ごとの暗号文である。

D1 は現行の認可、世代・履歴先頭・暗号化名、対象参加 ID、残存メンバーのロールと承認済み端末を照合する。次世代の履歴・暗号化名・配布、対象の失効、未使用招待の無効化を同じバッチで確定する。受領に失敗した端末は未送信データと最後に検証した履歴を保持する。端末失効で既存セッションと配布の取得は止まり、取得済みの鍵は次の共有鍵更新まで効力を持つ。通常失効と復旧時の一括失効では、失効端末への現行 Grant を削除する前に、対象のワークスペースを同じ D1 バッチで鍵更新待ちにする。所有者の更新が確定するまで旧世代のクラウド書き込みを拒否する。他の参加者が停止を知るのは次回の状態取得時であり、通知の到達は認可条件に含めない。

所有者端末は未確定の署名済み操作と、受領鍵・暗号化鍵履歴を検証した確定済みチェックポイントを分けて IndexedDB に保持する。署名付きチェックポイントは前のチェックポイントの SHA-256 ダイジェストと世代、累積失効端末 ID を含み、D1 は履歴と配布を同じバッチで保存する。受領端末は直接照合済みの初回署名者を信頼起点とし、欠落世代を取得して直前に認められた所有者端末の署名・参加 ID・失効集合・暗号化鍵履歴との一致を検証する。確定済みの同一世代の分岐・巻き戻しを拒否する。新規参加資格は端末指紋の再照合では承認できない。既存参加資格のロール変更や端末追加・除外は、前状態と変更後の集合を明示確認し、変更内容を束縛した承認と再認証を経た署名に限る。不確実な応答では同じ候補を再送し、確定済み状態の継承または明示的な CAS 拒否後の再確認で候補を解消する。承認済みの参加資格・端末の失効は共通の状態として署名済み候補と同一トランザクションで別に永続化し、候補の破棄や旧 Grant の再提示では撤回しない。以降の鍵更新では両方の失効対象を配布先から除外し、より新しい検証済みチェックポイントで参加資格の除外または端末の累積失効が確定した場合にのみ解消する。API が失効対象を承認済み端末として提示し続ける場合でも鍵を配布せず、サーバー側の配布条件と一致しなければ更新を保留する。侵害サーバーによる未観測の分岐・失効、別端末の最新状態の秘匿は独立した鮮度確認なしには検出できない。既存のレビュー専用端末別配布データには署名履歴がないため、移行後も旧暗号文は保持するが更新は保留する。本番公開条件は維持する。

通常構成では P-256 ECDH/ECDSA と HKDF-SHA-256、AES-256-GCM を使用し、耐量子検証構成では後述の共通スイートを使用する。アカウント用の DeviceKeyGrant と文脈を分離し、未知のスイートを拒否する。本番公開には [#274 の共通暗号契約](https://github.com/kenshiro41/veylo/issues/274) との整合、端末別配布を維持した加入・再参加、全端末喪失後の復旧、旧 PWA の移行確認が必要となる。能動的な API 侵害で端末に一度も通知されていない失効の鮮度には、独立した検証経路が必要となる。

### 端末暗号の移行判断（開発用 `pq-review`）

通常構成の端末配布は ephemeral ECDH P-256、端末署名は ECDSA P-256、復旧認証は Ed25519。過去の Grant と暗号文を保存した第三者が将来 ECDH を破れば、当時の VAK と、その VAK で開ける VMK が漏れるおそれがある。将来の署名偽造による端末追加や配布先の差し替えは別の脅威である。TLS、WebAuthn 認証器の署名、PRF、本文の更新者証明はそれぞれ独立した境界であり、以下の方式だけで完全な耐量子性を保証しない。

- **配布**　[ML-KEM-768（FIPS 203）](https://csrc.nist.gov/pubs/fips/203/final) と既存の HKDF-SHA-256 / AES-256-GCM を組み合わせる。古典鍵とのハイブリッドを第一候補としたが、[PQ HPKE](https://datatracker.ietf.org/doc/draft-ietf-hpke-pq/) と [X-Wing](https://datatracker.ietf.org/doc/draft-connolly-cfrg-xwing-kem/) は検証時点でドラフト。独自の combiner は採用しない。この構成で ML-KEM が破られると古典成分による保護はない。HPKE との相互運用は主張しない。
- **署名**　[RFC 10073](https://www.rfc-editor.org/rfc/rfc10073.html) の ML-DSA-65 + Ed25519 + SHA-512 の署名手順を使用する。両署名の検証を必須とし、端末 proof、個人・共有 Grant、共有 checkpoint、復旧認証を対象にする。復旧署名鍵はアカウントと世代別の導出ラベルで分離する。署名の検証だけで相手の本人性は確定しない。既存の直接照合、双方向の承認、署名鍵のピン、失効記録を維持する。
- **形式**　クライアントと Worker の開発ビルドが同じ `PQ_SUITE` を選ぶ。要求による切替はない。公開鍵は署名用 1,952 + 32 bytes、KEM 用 1,184 bytes、署名は 3,309 + 64 bytes。個人・共有ともに既存の `ephemeralPublicKey` 列に `VQ2_` と 1,088 bytes のカプセル化結果を格納する。バイナリはパディングなしの canonical base64url。端末指紋と署名入力に suite を含め、Grant の用途、配布元・先、鍵、ID、世代、カプセルを AAD または署名済み checkpoint で束縛する。用途別 HKDF の info は AAD 全体の SHA-256。AEAD 自体には完全な AAD を渡す。OOB の秘密と要求 ID は従来どおり 32 bytes で、公開鍵は認証対象に含める。個人 VAK と共有鍵の配布を混用しない。
- **保管**　端末は署名用と KEM 用に独立した非抽出 HKDF CryptoKey を生成し、アカウント別 IndexedDB に保存する。生成・署名・カプセル解除時に導出した秘密値を JS が扱う。作業バッファは使用後に消去するが、ライブラリ内部のコピー、JWK、GC の消去時期を保証できない。XSS や改ざんされたクライアントは再導出でき、非抽出の署名専用鍵と同等の保護はない。API には公開鍵・署名・暗号文だけを送り、秘密鍵、復旧キー、VAK、VMK を送信・記録しない。

**移行境界**　対象は復旧認証を登録した単一の承認済み端末で、共有先がない同期アカウント。既存端末へのログインと再認証に限り、WebAuthn に加えてサーバー登録済み鍵と一致する旧端末証明を認める。登録・新しい Grant・通常の署名検証には認めない。ログイン・再認証はセッション確定時にも検証した署名鍵と暗号化鍵の一致を要求する。移行が成立した場合だけ、同じバッチ内で操作中のセッションを除く当該アカウントのセッションを失効させる。新旧両端末鍵と両復旧認証鍵で次の鍵束と鍵の対応を証明し、自己 Grant をローカルで復号照合する。D1 は基準版、旧鍵、承認状態、配布先、共有の有無を更新時に再確認する。復旧キー再発行と同じバッチで端末公開鍵と指紋を差し替え、`users.min_device_suite` を 2 に進める。新規登録でも 2 に設定し、旧形式への後退と旧 Grant の登録を DB でも拒否する。応答喪失時は自己 Grant と鍵束の読み戻しで確認できた移行前後の指紋の組だけを再承認の対象から外す。旧証明の例外は隔離した開発検証中だけとし、本番公開までに削除する。

**旧クライアントの書き込み**　`pq-review` では移行前から、ログアウトを除く変更 API の `X-Veylo-Suite` と WebSocket の各書き込みフレームの `suite` に `PQ_SUITE` を要求する。欠落・不一致は HTTP 400 または WebSocket 切断（1008）で拒否する。接続済みの旧タブも対象とし、未送信の変更は端末に残す。これは旧版の誤送信を防ぐ互換性検査であり、申告値は端末の真正性や暗号文の鍵世代を証明しない。署名検証、鍵世代の照合、D1 の更新条件は別途必要となる。

新しい VAK と個人 notes VMK は独立に生成する。現行メモの本文・ナビゲーション・削除済み行は通常の再暗号化と同期経路を使用する。世代の確定だけでは全行の再暗号化や同期完了を証明できない。CRDT、履歴、添付、表示名、旧バックアップ、未同期データには上表の保持条件が適用される。旧 VMK は過去世代の復号のため新しい鍵階層から引き続き開ける。旧暗号文・外部コピーの秘密性は遡及して改善しない。

**公開と切り戻し**　検証は隔離したプロファイル・ローカル DB の合成データで行う。移行前なら旧ビルドに戻せる。確定後は同じ暗号世代に対応した版で再開し、DB や端末を旧版で書き戻さない。障害時は新規移行を停止し、端末データを維持して修正版で復旧する。ハイブリッド KEM の採否、[実装の独立監査](https://github.com/paulmillr/noble-post-quantum#security)、複数端末と既存共有の信頼再確立、旧版 Worker への切り戻し防止、未同期データの再暗号化完了確認、実機・PWA と実行予算の検証が済むまでは公開しない。共有の再署名や旧端末の一括失効を自動実行しない。測定条件は[検証記録](performance-history/2026-12-13-pq-grants.md)に記す。

## 認証と鍵権限

- **WebAuthn**: challenge は 256-bit 乱数相当、有効期間 5 分、用途とユーザー / セッションに束縛し、verify 前に `DELETE RETURNING` で 1 回のみ消費します。署名・RP ID・正確な Origin・User Verification（`required`）・credential counter（CAS 競合検出）を SimpleWebAuthn で検証します。認証器ローカルの UV（PIN / 生体認証）の試行回数制限は各認証器・OS 側で強制され、サーバーからは観測しません。
- **セッションと端末 Cookie**: 認証用にそれぞれ独立した 256-bit 乱数を生成し、DB には SHA-256 ハッシュのみ保存します。HTTPS では `__Host-`、`Secure`、`HttpOnly`、`SameSite=Strict`、`Path=/` を付与します（`localhost` の HTTP 開発時のみ `Secure` / `__Host-` を外す）。[セッション](AUTHENTICATION.md#クラウドセッションの寿命)は最長 24 時間・無操作 1 時間、端末認識は 1 年間有効です。`veylo_device` Cookie は最大 16 アカウント分の独立トークンを `.` 区切りで保持してアクティブアカウントを index 0 へ配置し、特定アカウントの端末失効・拒否・整理で他アカウントのトークンを巻き添え削除しません。
- **再認証**: 重要な鍵更新・端末操作・予備パスキー登録はサーバー側で 5 分以内の Passkey 再認証を要求し、UI は操作の実行時に再認証を行います。バックアップ書き出し・復元には 256-bit 復旧キーが必要です（旧 Argon2id 形式バックアップの読み込みも復旧キーによる一度きりの移行復元のみ受け付けます。詳細は [AUTHENTICATION.md](AUTHENTICATION.md)）。
- **マルチアカウント分離とログアウト**: ローカル永続データはアカウント / ローカル保管庫単位の IndexedDB `veylo-account-<accountId>` へ分離し、`localStorage` レジストリ `veylo-accounts-v1` には最小限の非機密メタデータのみ保持します。`logout()` は未保存編集の暗号化保存（失敗時は中止）後にサーバーセッションを終了し、メモリ上の鍵・`sealedVak`・`Y.Doc`・Blob URL・TanStack Store / QueryCache を破棄して対象 DB を閉じます（暗号化済みキャッシュ・outbox・履歴・カーソル・端末鍵は当該 IndexedDB 内に保持）。サーバーログアウト未確定時は `pendingLogoutAccountId` によるフェイルクローズで旧セッション復元や別アカウントへの切り替えを禁止します。暗号化データの消去はアクティブアカウントのみを削除する `deleteLocalData()` で行います。
- **端末承認・`deviceProof`・2 要素復旧**: 新しいブラウザは Passkey 認証後も `pending` となり、承認済み端末の承認または 2 要素復旧まで保護 API へアクセスできません。承認方式にかかわらず、承認端末が `deviceBindingTranscript` でフィンガープリントを再計算して独立経路の承認要求と照合し、明示承認・再認証後に一時 ECDH + HKDF-SHA-256 + AES-GCM で 256-bit VAK をラップして `deviceGrantSignTranscript` に ECDSA 署名します。D1 は端末承認状態・フィンガープリント・承認者セッション・VAK 世代の条件下で状態と Grant を原子的に更新します（再照合を明示した承認リクエストでは既承認端末の Grant 更新可）。Grant 取得には承認済み再認証セッションと対象端末の `deviceProof` が必要です。全端末喪失時の 2 要素復旧（`/api/devices/recover/verify`）では、直近 5 分以内の Passkey 再認証を伴う `pending` セッション・新端末の `deviceProof`・256-bit 復旧キーから HKDF 導出した Ed25519 秘密鍵による署名（`recoveryPublicKey` で検証）のすべてを必須とし、必要に応じた他端末・他セッション・他鍵共有の一括失効を同一トランザクションで確定します。この過程で秘密の復旧キーや VAK の平文をサーバーへ送信することはありません（手順詳細は [AUTHENTICATION.md](AUTHENTICATION.md#端末失効vak-ローテーション2-要素復旧)）。
- **再認証と競合**: 旧ハッシュ・利用者・端末・期限・承認状態・端末公開鍵・パスキーの所有者と公開鍵・カウンターを D1 の条件付き更新で再照合します。成功時のみ同一バッチでカウンターと必要な端末鍵登録を確定し、コミット後に新 Cookie を返します。旧ハッシュは認可・再接続・鮮度の継承に使えません。初回交換時に元のトークンの SHA-256 ハッシュを系列 ID（`family_id`）として固定します。交換後の Cookie は毎回新しい乱数と系列 ID を連結し、**全体のハッシュ**だけで認証します。ログアウト時だけ初回トークンのハッシュまたは後続 Cookie の系列 ID と同一端末 Cookie を照合し、何度交換されても当該系列の現行行を削除できます。系列 ID 単体には認証権限がなく、別ログインには引き継ぎません。履歴行は保持せず、現行セッションの削除とともに照合も終了します。
- **期限の強制**: HTTP、D1 の保護操作、Durable Objects の送受信・再検証で D1 時刻と同じ有効期限式を使います。接続に保存した絶対期限は早期拒否用です。無操作期限は D1 で毎回再評価し、操作通知は認証済みの利用者・端末と一致する場合にだけ受け付けます。失効済み行は通知では復活しません。
- **端末失効・Passkey 失効・全セッション終了**: 失効は全保護エンドポイント・WebSocket で検証し、該当端末のセッションと `device_key_grants` を即座に削除します。承認済み端末失効時は `DEVICE_REVOKED`（`1008` / `401`）で単純な `SESSION_EXPIRED` と区別し、正規クライアントが `lockVault()` でメモリ上の鍵・平文を破棄します（通常のセッション終了・全セッション終了・単純な期限切れではローカル編集継続契約に従いクラウドセッションのみ終了）。失効・拒否済み Cookie での再ログイン時は旧 Cookie を無効化して新しい `pending` 端末を発行します。最後の承認済み端末の単独失効は DB 条件で拒否し、Passkey 失効は削除前に 2 個以上あり削除後も最低 1 個が残る場合に許可し（PRF ラップが 0 個になる場合も含む）、該当 credential 作成セッション（および移行前 `credential_id IS NULL` セッション）のみ終了します。全セッション終了は承認済み端末と直近再認証を要求し、対象アカウントのセッションのみ削除します。他者の共有ワークスペース招待と自身の別端末ログインは UI と所有者検証（`ownerId === bundle.id` の拒否）で分離します。

### DeviceKeyGrant の信頼連鎖とサーバー侵害時の保証範囲

端末間 ECDH + ECDSA 鍵共有と Ed25519 復旧認証について（正常な JavaScript 配信が前提。配信元侵害は「脅威モデル」の対象外）、侵害されたサーバー / 中間者に対する保証範囲は次のとおりです。

| 対象                                                     | API / D1 侵害時の扱い | 根拠と境界                                                                                                                                                                                       |
| -------------------------------------------------------- | --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 承認操作中の既存 VAK の機密性                            | **保護される**        | 承認端末は再計算した公開鍵フィンガープリントを、直接受け取った承認リクエストと照合してから VAK をラップする                                                                                      |
| 正当な `DeviceKeyGrant` の改ざん・再署名・転用・リプレイ | **検出される**        | `deviceGrantAAD` が `approverKind`・`approverSignPublicKey`・双方の端末 ID / 公開鍵・`userId`・`accessKeyVersion` を束縛し、受取側は `expectedAccessKeyVersion` と自己署名鍵のピン留めを検証する |
| 自己 `DeviceKeyGrant`（PRF / 復旧後の再ログイン）        | **検出される**        | `approverDeviceId === pair.deviceId` の自己 Grant では `approverSignPublicKey` をローカルの `pair.signPublicKey` と照合するため、サーバーによる偽鍵差し替えを拒否できる                          |
| 初期化済み端末（`db.bundle` 保存済み）での鍵束更新       | **保護される**        | `validateRemoteBundle` と `verifyLocalKeys` により、既存の保管庫 ID・復旧経路・暗号文復号と整合しない偽の `KeyBundle` への差し替えを拒否する                                                     |
| 初回ログイン直後の未初期化新端末への偽保管庫提示         | **検出される**        | OOB の confirmation MAC または手動方式の直接受領した承認確認情報で、承認者鍵・署名付き Grant・鍵束を照合する。復旧では手元の復旧キーで鍵束を認証復号する                                         |
| VAK ローテーション時の承認済み端末一覧の差異             | **検出される**        | 確認済みの配布先集合と API の承認済み一覧が一致する場合に限り、ローカルの鍵で Grant を生成する。別端末で起きた未観測の失効の鮮度は保証範囲外                                                     |
| 可用性（承認拒否、Grant 隠蔽、DoS）                      | **保証対象外**        | サーバーは Grant の削除・未返却・端末失効を任意に起こせる。全端末や承認経路を失った場合は手元の復旧キーによるオフライン解除と暗号化バックアップを利用する                                        |

旧形式（`approverKind` / `approverSignPublicKey` を AAD に含まない既存の `device_key_grants` 行）は受取側検証でフェイルクローズとなるため、更新後は該当端末を Passkey PRF または復旧キーで 1 度解除して自己 Grant を再保存してください。

### 端末鍵のトラストアンカー

設計根拠は [Issue #12](https://github.com/kenshiro41/veylo/issues/12) を参照してください。前提は、API / D1 から独立した経路で利用者が両端末を照合でき、承認端末の保管庫とクライアント実行環境が信頼できることです（同一オリジンでの任意 JavaScript 実行侵害はこの前提を破ります）。

- **初回承認の共通不変条件**: 独立経路による新端末鍵の真正性確認、解除済み承認端末での明示操作と Passkey 再認証、署名付き Grant・鍵束・鍵世代の受取側検証を必須とします。サーバーの承認状態にかかわらず未照合マーカーを保持し、ローカル照合・鍵束保存・ピン保存・マーカー消費を同一トランザクションで完了してから自己 Grant 保存・同期へ進みます。
- **自動表示と解除**: 有効な初回認証がある待機画面では、現在の要求が未変更で、OOB の発行履歴と明示的な手動方式の選択がないことを IndexedDB トランザクションで確認してから QR 要求を発行します。既存 OOB 要求の所有者が別タブで進行中か、登録結果が不明かをローカルマーカーから判別できないため、再認証後も更新には明示操作を必要とします。自動解除は D1 の承認状態と現行セッション、初回認証の期限、メモリ上の要求所有権を検査し、既存の OOB 照合と原子的な受領処理を使います。通知だけで解除せず、期限切れの初回認証から WebAuthn を自動起動しません。
- **OOB 方式（v2）**: 新端末が独立した 256-bit 秘密と公開要求 ID を生成します。双方は canonical base64url 43 文字で表現し、要求の有効期限は 5 分です。QR または承認リンクで直接渡した秘密を IKM、要求 ID を salt とする HKDF-SHA-256 で用途別の非 extractable HMAC-SHA-256 鍵を導出します。request MAC は方式・版・要求 ID・アカウント・対象端末 ID・両公開鍵・フィンガープリント・発行時刻・期限を束縛し、confirmation MAC はさらに承認者 ID・両公開鍵・フィンガープリント・署名付き Grant・鍵束と世代を束縛します。固定順序の UTF-8 JSON transcript と正規化済み Grant / KeyResponse の詳細は `packages/crypto/src/device-approval.ts` と固定ベクトルテストを正本とします。D1 は要求と対象セッション、旧 Grant、現行鍵世代、承認者の認可を CAS で照合し、端末承認・Grant・確定結果を同一バッチで確定します。確定結果の再読取は可能ですが、再発行・取消・期限切れ・鍵更新では旧結果を受理しません。
- **QR と承認リンクの搬送境界**: 同一の `/device-approval#v2.<requestId>.<secret>` を用い、厳格に origin・path・canonical 形式を照合します。QR の生成と読み取りは端末内で行い、カメラは明示操作時のみ起動し、所有権喪失後に解決した stream も全 track を停止します。承認リンクは別ドキュメントへのブラウザナビゲーションで開き、custom client entry がルーター・監視の起動前に fragment を消去します。失敗時は起動停止し、秘密を含まない固定 URL へ置換します。GET やプレビューは承認を確定しません。秘密を HTTP、分析、ログ、永続ストアへ送信しません。ブラウザ履歴同期・拡張機能・共有アプリ・クリップボードの漏洩までは保証できません。
- **承認リンクの導入条件と更新通知の境界**: 新 Service Worker は `/api`、`/device-approval`（配下を含む）、`/sw.js` の汎用キャッシュフォールバックおよびインターセプトを拒否し、キャッシュ投入前に HTTP 応答・Content-Type・SHA-256・HTML 世代メタタグを検証します。更新通知 UI（`AppUpdateBanner` / `SettingsUpdateAction`）は固定の非機密文言のみを表示し、メモ本文・タイトル・アカウント情報・内部エラー本文を含めません。新 HTML が旧 controller 下で起動した場合でも、待機中 SW の世代がドキュメント世代と一致する場合に限りリロードなしで controller を整合します。起動前の秘密除去は、この受領境界を備えたクライアントが実行される場合に成立します。旧 worker がオフラインで旧シェルを返す状況は保証範囲外です。配布時は受領ページと承認パスを除外する Service Worker を先行させます。実際に配布済みの旧世代からオンラインで更新し、新しい worker が制御を取得した後はオフラインの承認 URL に旧シェルを返さず、オンライン復帰後は起動前に fragment を除去することを確認してから、承認リンクを提供します。未更新でオフラインの受領側はオンラインで更新を完了してからリンクを開きます。
- **手動方式（v1）**: 秘密の機密性を確保できない経路でも、双方が直接受け取る情報の真正性を確認できる場合の代替です。アカウント・端末 ID・公開鍵フィンガープリント・32 バイト乱数を含む要求と、双方の鍵・乱数・署名付き Grant・鍵束・世代を束縛する正規化 SHA-256 ダイジェスト付き確認情報を双方向で照合します。明示選択時のみ利用し、OOB から切り替える場合は新しい要求を発行します。短い数値コードや共有 PRF 単独の承認は採用しません。
- **残余リスク**: OOB は正常なクライアント配信と、利用者が承認済み端末へ秘密を機密かつ真正に伝達できることを前提とします。秘密の撮影・盗み見・転送・漏洩と侵害 API が組み合わさった場合、MAC の独立した相互認証保証は失われます。正規 API の認可・端末署名・再認証・ピン検証は維持しますが、256-bit の推測耐性は漏洩耐性ではありません。共有 PRF は既存 VAK ラップ・解除にのみ利用し、独立した承認根拠にはしません。
- **未確定配布先**: Grant 公開前に認証済み対象鍵を未確定 pin として保存し、成功応答または承認済み相手との直接照合・再認証で確定します。取消・期限切れを保存前に確認し、送信後の不確定状態は保持します。未確定の間はローテーションを停止し、明示的な拒否・失効で解消した場合は鍵共有済みの可能性を考慮してローテーションを要求します。サーバー一覧だけで配布先を追加・除外しません。
- **信頼起点の不変条件**: 通常の端末追加では初回の PRF 解除や Grant フォールバックにもこの照合を適用します。`approved`・Grant 応答の承認者鍵・自己署名はサーバー外の信頼根拠を与えません。全端末喪失時は、手元の復旧キーで鍵束をローカル認証復号できた時点を復旧端末の信頼起点とし、復旧 API 成功や応答中の `recoveryPublicKey` から他端末のピンを作成しません。
- **VAK ローテーション時のピン検証**: ピンは `(userId, deviceId)` ごとに署名・暗号化公開鍵を保持します。新規配布先や未照合の既存端末は直接照合で相互にピンを作成します。ローテーション時は利用者がローカルで信頼済みの配布先を明示確認し（自端末鍵はローカル鍵ペアから取得）、サーバーの承認済み集合と照合します。未知・差し替え・重複・欠落・ローカル失効済み端末があれば `createGrantsForDevices` へ新 VAK を渡す前に中断して確認を促し、一致した場合のみピン留め公開鍵で Grant を生成して `/api/keys` の全承認済み端末検証と CAS を通します。受取端末もローテーション元署名鍵を自ピンと照合し、失効済みピンは失効状態を保持して同一端末 ID の再提示を拒否します。
- **移行と保証境界**: 既存鍵束・ローカル暗号文・復旧経路を保持し、未照合の既存端末は必要時に直接照合または復旧キー解除へ案内します。ピン未作成の別端末がオフラインの場合はローテーションを延期するか失効を判断します。署名付き端末ディレクトリは端末間共有が可能になる一方、保護されたルート鍵配布・更新権限・競合処理・独立した最新状態確認経路が必要となり、いずれの方式でも独立確認なしに別端末の未観測失効や古い一覧提示を完全には検出できません。
- **検証要件**: 初回承認では正規 2 端末と復旧経路の成功、および帯域外確認欠落・不一致・署名者変更・別アカウント/別端末転用・乱数再利用・鍵束/世代不一致の解除・同期前拒否を確認します。配布時は自端末と照合済み端末の新世代取得、および追加・差し替え・重複・欠落・既知失効端末を含む応答での Grant 送信拒否を確認します。旧端末再ログイン・ローカルピン消失・鍵更新競合後の再試行でもサーバー応答のみを根拠にピンを再作成しないことを確認します。

## XSS / CSRF / 分離

### ネットワーク・ヘッダー・API 境界

- **変更 API**: 正確な Origin、`X-Veylo-Request: 1`、JSON `Content-Type` を要求します。CORS は開放しません。`SameSite=Strict` に加え、ヘッダーと Origin を検証します。
- **Workspace WebSocket・本人脱退境界**: 正確な Origin、HttpOnly セッション Cookie、承認済み端末、共有権限を照合します。共有ワークスペースの WebSocket は選択購読経路（`/api/sync/socket`）へ統一し、旧ページルーム経由の共有接続（`/api/pages/:id/socket?workspace=...`）は `409 CLIENT_UPDATE_REQUIRED`、旧接続は新コードで最初のフレームを処理する際に `1012 SYNC_REQUIRED` で遮断します。配備時の古い Durable Object の動作継続とアイドル接続の切り替えは [Cloudflare のコード更新手順](https://developers.cloudflare.com/durable-objects/deployments/durable-objects-code-updates/) に従って検証します。履歴取得は読み取り認可と同一 D1 スナップショットで行い、ページ版追記は有効端末セッション・所有者または `editor`・現行鍵世代・`rotationPending = 0`・CAS を単一 D1 文で検証します。再送も現在の書き込み認可を照合してから対応イベントを返します。配信時は購読ページで絞った宛先を再認可し、通常の ping を含む全 status 応答で、カーソル・ページ版・ワークスペース情報の取得後、送信直前にもセッションと権限を再確認します。`notifyWorkspace` によるロール変更・本人脱退・共有停止時は対象ワークスペースのスコープルーム内の接続を再認可し、非選択購読ソケットも権限喪失時に即時 `4004 WORKSPACE_ACCESS_CHANGED` で切断します。`/api/workspaces/join` は `membershipId` と `keyVersion` を必須とし、`WorkspaceAccess` の AES-GCM AAD に `membershipId` を束縛するとともに D1 `workspace_members.joined_key_version` を保持し、再参加側クライアントが旧世代の保留下書きや旧 PWA キャッシュの鍵を誤送信しないよう隔離します（保留下書きは個人保管庫への複製または現世代へ明示的に再暗号化して同期キューへ登録可能）。Hibernation attachment にセッションハッシュ・絶対期限（`sessionExpiresAt`）・ページ ID を保持し、期限切れ・ログアウト・失効時は `1008 SESSION_EXPIRED` で切断します。共有スコープの再認可でセッション失効と所属変更を区別できない場合は `4004 WORKSPACE_ACCESS_CHANGED` で切断し、再接続前に両方を再確認します。各フレームにサイズ制限とセッション単位レート制限を適用します。Turnstile は未認証の登録・ログインおよび匿名 API 要求（`/api/me`・`/api/session/activity` を除く）に適用し、有効な認証済みセッションの通常データ API・同期・WebSocket では再要求しません。
- **一覧用暗号文の検証**: 一覧用暗号文の AES-GCM AAD は Vault・ページ ID・鍵世代・削除状態を含みます。本文側では従来の CRDT 検証に加え、復号した一覧と本文の属性一致を検証します。隔離した暗号文と受領位置は、利用可能な本文や確認済みリビジョンと区別して永続化します。
- **セキュリティヘッダー・ログ**: HSTS（HTTPS 本番）、`nosniff`、`no-referrer`、`frame-ancestors 'none'`、`object-src 'none'`、`base-uri 'none'`。API は `no-store`。API / WebSocket のエラー・同期ログおよびフロントエンドの PostHog 例外監視は、固定の許可リストコード・操作名・アプリバージョン・環境・ランダムな相関 ID・安全なバンドル内スタック位置情報のみを記録し、任意の `error.message` / 生スタック / `cause`、SQL と引数、Cookie / token / ユーザー・ページ・セッション ID / 暗号文 / 平文メモは送信・出力しません（`observability.redact_query_string: true`、Session Replay / Autocapture / Person Profile / 永続ストレージ無効。詳細は [OBSERVABILITY.md](OBSERVABILITY.md#1-セキュリティプライバシー境界ゼロ知識不変条件)）。
- **レート制限・入力検証**:
  - **エッジレート制限**: `/api/auth/*`・`/api/turnstile/verify`・`/api/devices/recover/*`・`/api/account/recovery-key/*` へ 20 件/分（`AUTH_LIMITER`）、その他 API へ 300 件/分（`RATE_LIMITER`）の Cloudflare Rate Limiting を適用します（実 IP ヘッダーをキーとし、binding 欠落は `503 RATE_LIMITER_REQUIRED` / `429 RATE_LIMITED`、実行時障害は `503 RATE_LIMITER_UNAVAILABLE` で fail closed）。
  - **認証失敗の種別と分散制限（ASVS V6 / NIST SP 800-63B-4 適用境界）**:
    1. **未認証パスキーログイン（`POST /api/auth/login/verify`）**: 非対称 WebAuthn 署名（≥ 128-bit）と使い捨て challenge・Turnstile（`veylo_human`）・IP 単位 `AUTH_LIMITER`・一律 `400 PASSKEY_INVALID` で防御します。第三者によるアカウント/認証器ロックアウト、クレデンシャル存在列挙（`429` と `400` の差異）、未知 `credentialId` による無限 D1 状態生成を防ぐため、未認証ログインでは credential / アカウント単位の D1 失敗カウンタを持ちません。
    2. **認証器ローカルの UV**: 認証器・OS 側のローカル制限に委ね、サーバーは `userVerification: "required"` / `requireUserVerification: true` のみを強制します。
    3. **認証済み再認証（`POST /api/auth/reauth/verify`）および復旧署名検証（`POST /api/devices/recover/verify`・`POST /api/account/recovery-key/verify`）**: 有効セッション保持者は Turnstile を再要求せず、PoP ローカルな `AUTH_LIMITER` を複数拠点から迂回し得るため、D1 `auth_failure_limits`（`key_hash` は用途・アカウント・認証器 ID の SHA-256 ハッシュのみ保持、`FOREIGN KEY (user_id) REFERENCES users(id)`）で強整合な分散制限を行います。上限は 15 分 TTL ウィンドウあたり `reauth_passkey` 10 回・`reauth_account` 20 回・`device_recover` 10 回・`recovery_key_register` 10 回とし、`INSERT ... ON CONFLICT DO UPDATE ... WHERE blocked_until <= now RETURNING` で複数 PoP 間の競合を直列化します。制限到達済みの事前判定で不要な D1 書き込みを抑止し、暗号署名・`deviceProof` 検証成功時にカウンタを即時削除、期限切れ行は定期 Cron（`removeExpiredAuthData`）で削除します。`reauth_passkey` 超過時は該当パスキーのみを拒否し、予備パスキーでの解除・復旧を妨げません。D1 制限照会・更新障害時は `503 RATE_LIMITER_UNAVAILABLE` で fail closed とし、ログには許可リストの固定コードと `operation: "auth_verify"` のみを記録します。
    4. **未知 credential**: 未認証ログインでは D1 状態を作らず `400 PASSKEY_INVALID` を返します。認証済み再認証では未知または他アカウントの `credentialId` に対して認証器行を作らず、呼び出し元セッションの `reauth_account` のみを加算して所有者照合前に `400 PASSKEY_INVALID` を返します。
  - **入力検証・データアクセス**: 全入力を Valibot で検証し、Repository クエリに所有者条件を含めます。R2 は所有者名前空間に固定し、Drizzle のバインドパラメータを使用します。
- **SSR / サプライチェーン**: 本番は事前生成した公開シェルを静的配信し、開発時・事前生成時の SSR も公開シェルのみです（CSP nonce 以外の秘密情報を router context / hydration payload へ含めず、KDF / 復号はクライアントモジュール限定、Server Functions で平文を扱わない）。ビルドはレビュー済み `bun.lock` と `bun install --frozen-lockfile --ignore-scripts` を使用します（固定バージョン・整合性ハッシュ・`bun audit` は既知依存の確認手段であり、依存パッケージ・ビルド環境・配信元の侵害に対する保証ではないため、これらの管理権限と配信内容レビューも E2EE の信頼境界に含みます）。

### XSS 発生時の暗号鍵悪用経路と防御境界

DOM 描画経路・CSP / Trusted Types・エクスポート不可（`extractable: false`）な端末秘密鍵（`DeviceKeyPair`）および `sealedVak` の悪用境界を管理します。

1. **未信頼入力から DOM への到達経路**
   - React コンポーネントは標準テキストエスケープのみを使用し、`apps/`・`packages/` 内に `dangerouslySetInnerHTML`・`innerHTML`・`outerHTML`・`insertAdjacentHTML`・`document.write`・`eval`・`new Function` は存在しません。
   - `@blocknote/core` の HTML ペースト解析は独立した不活性ドキュメント（`document.implementation.createHTMLDocument`）で行われ、リンクは `isValidLink`（危険スキームを空文字へ変換）および `@blocknote/react` の `sanitizeUrl`（`javascript:` を `#` へ変換）で制限します。
   - 添付ファイルは `VaultAttachments.attachmentUrl` が `^veylo-file:[0-9a-f-]{36}$` のみを許可し、復号バイト列の先頭マジックバイトから判定した画像 MIME（`image/png`・`image/jpeg`・`image/gif`・`image/webp`）または `application/octet-stream` として Blob URL を生成するため、`text/html` や `image/svg+xml` として実行されません。Notion インポートも危険な URI スキーム除去・外部メディアのリンク化・`.svg` / `.html` の `file` ブロック強制を行います。
   - ルート・ハッシュリンクは `usePageLinks`（`idSchema` と `^#(page|file)=[UUID]$`）および `useAppLink` / `parseWorkspaceInvitation` で厳格検証し、フラグメントは `history.replaceState` で即座に除去します。`_workspace.tsx` は `ssr: false` であり、hydration payload に秘密情報は含まれません。
2. **CSP / Trusted Types の現状と制約**
   - 静的シェル（`apps/web/pwa.ts`）はインラインスクリプトの SHA-256 ハッシュ、動的シェル（`apps/web/src/server.ts`）はリクエスト単位の 192-bit nonce を使用し、本番では `'unsafe-inline'`・`'unsafe-eval'`・`'wasm-unsafe-eval'` を許可しません（開発時の HMR 用 `eval` 許可は `localhost` のみ、`style` の inline は Ariakit / BlockNote に必要）。
   - 外部スクリプト許可は `https://challenges.cloudflare.com/turnstile/v0/api.js` の単一パスに限定し、Turnstile iframe は同ホストを許可します。ローダーは保管庫と同じページで実行されるため Cloudflare も信頼対象であり、ローダーやリダイレクト先が侵害された場合は CSP やエクスポート不可（`extractable: false`）な `CryptoKey` で解除中の鍵利用・平文窃取を防げません。
   - `img` / `media` / `worker` は `self` とローカル Blob 等に限定し、外部ファイル URL の自動読み込みを拒否、HTML / SVG 添付の実行を禁止します。`object-src 'none'`・`base-uri 'none'`・`frame-ancestors 'none'`・`form-action 'self'` を設定し、API 応答には `default-src 'none'; frame-ancestors 'none'` を付与します。
   - Trusted Types 強制（`require-trusted-types-for 'script'`）は、`@blocknote/core`・`@blocknote/react` 内部の `innerHTML` / `dangerouslySetInnerHTML` および Turnstile の動的 `script.src` 代入が未対応のため未導入です。任意文字列を素通しする既定ポリシーはセキュリティ効果がなく誤認を招くため追加しません。
3. **エクスポート不可（`extractable: false`）な端末秘密鍵（`DeviceKeyPair`）・`sealedVak` の悪用経路と緩和策**
   - `extractable: false` は鍵の平文エクスポートを防ぐものであり、同一オリジン上の悪意ある JavaScript による Web Crypto API 呼び出し（復号・署名）自体は防ぎません。保管庫の**解除中**または直近 5 分以内の Passkey 再認証済みセッション中に XSS が発火した場合は、同一オリジン JS による `VAK` / VMK / 平文および `sealedVak` の利用が成立します（脅威モデル対象外）。
   - 保管庫の**ロック時**（`lockVault`）は `runtime.keys`・`runtime.sealedVak`・`pendingPasskey`・`Y.Doc`・添付 Blob URL を即時破棄し、さらに `/api/devices/grant/options` および `/api/devices/grant/claim` が直近 5 分以内の Passkey 再認証（`recent(c)` + D1 `accounts(c, true)`）を必須化しています。これにより、ロック後に再認証期限（5 分）を過ぎたブラウザ上で同一オリジン JS が実行されても、IndexedDB 内のエクスポート不可（`extractable: false`）な端末秘密鍵（`DeviceKeyPair`）とセッション Cookie を組み合わせて `DeviceKeyGrant` を取得・`VAK` を無認証復元する経路を遮断しています。`addPasskeyWrapWithAccessKey`・`unwrapWithPrfOrGrant`・`resolveVakForSpare` を含む鍵一時バッファは失敗経路を含めて使用後にゼロ化します。

## Notion インポート

- Notion の Markdown & CSV エクスポートは信頼しない入力としてブラウザ内で処理します。ZIP の絶対パス・親ディレクトリ移動・正規化後重複パスを拒否し、再帰深度・エントリー数・入力サイズ・宣言展開サイズ・実展開累計サイズを制限します。Markdown / CSV サイズ、CSV 列・セル数、取り込みページ・添付数、既存暗号文サイズ上限も検証します。
- 元の ZIP・Markdown・CSV はサーバーや永続ストアへ平文で送信・保存しません。プレビューはメモリ上のみで、全件を暗号化した後に一括保存し、エラー時は添付や同期キューを含めてロールバックします。HTML 実行表示は追加せず、危険な URL スキームを除去し、外部メディアは自動取得せずリンクへ変換します。SVG / HTML 添付は画像として表示せず通常のファイルとして扱います。
- 元の Notion エクスポート自体は平文ファイルであり、Veylo 内の暗号化はユーザーディスク上の元ファイルを変更・暗号化しません。

## リプレイ / 巻き戻し

- **検出機構**: 使い捨て WebAuthn challenge、永続 `mutationId`、ID 再利用時の内容比較、CAS、単調同期カーソル、確認済み revision / バージョンの対応、鍵束 CAS とクライアント既知バージョンで検出します。サーバーは tombstone を保持し、単に行を削除しません。
- **原子性と収束**: 更新・履歴・イベントはサーバーの同一トランザクションで保存後に ACK を返します。応答喪失時は同一 `mutationId` で再送しイベント重複を防ぎます。CRDT の重複・逆順収束とサーバー履歴鮮度は別に検証します。未送信編集との競合では受理済み最新バージョンを保持して古いイベントで上書きせず、受信イベント・ACK・競合応答・競合確定時に、確認済みのページ版と revision ID の対応を双方向に照合します。未送信履歴と隔離版は確定版に含めません。現在版を示す競合応答と競合確定では、送信時・現在の未送信基準版および確認済み版より古い現在版の提示を拒否します。過去の履歴イベントの取得とは区別します。
- **ローカル確認位置の単調性**: 端末が ACK または更新で確認した最大カーソル（`sync-head:<vaultId>`）を保管庫ごとにローカル DB へ単調保存します。ACK 記録は送信待ち削除・版番号更新と同一トランザクションで行い、HTTP 全同期取得（`pullChanges`）で確認済み位置に達しない履歴が返った場合はカーソルを進めず失敗させます。選択購読 WebSocket（`VaultStream`）も単調な `navigation-cursor:<vaultId>` と一覧 `previous` 連鎖・ページ版 `version` 連続性を検証し、欠落時は間の履歴を飛ばさず WS `read` または HTTP ストリームで追いつきます（旧 WS ヒントは HTTP 取得を起動）。個人保管庫と共有ワークスペースの確認位置は分離します。なお AES-GCM / AAD が認証するのは各アイテム・一覧・添付の属性（`vaultId`・`id`・`revisionId`・`keyVersion`・`updatedAt`・`deleted` 等）に限られ、サーバー採番の `version`・`cursor`・履歴連鎖・保管庫全体のアイテム集合は束縛しません。
- **初回端末の履歴鮮度（意図的な保証範囲外）**:
  - 初めて使う端末やローカル DB を消去した端末には信頼済み履歴チェックポイントがありません。確認位置は取得履歴末尾の巻き戻し検知であり、履歴全体の完全性を証明しません。カーソルは他利用者・保管庫と共通のサーバー採番のため、数値の飛びのみでは欠落を判定できません。悪意あるサーバーによる未見更新・途中イベントの隠蔽、確認位置以上の古い暗号文の整合提示、将来バージョン・カーソル偽装は完全には検証できません。
  - [Issue #21](https://github.com/kenshiro41/veylo/issues/21) の評価に基づき、初回端末における悪意あるサーバーからの履歴鮮度・網羅性・非欠落保証は**意図的な保証範囲外**とし、署名付きチェックポイント・透明性ログ・端末間履歴照合は不採用としました（理由: 署名付きチェックポイント単独では初回端末への古いチェックポイント提示を防げず外部証人が必要になること、外部ログは単一 Cloudflare Worker + D1 / R2 構成に反すること、リビジョン間ハッシュ連鎖は単体自己完結スナップショット（[ARCHITECTURE.md](ARCHITECTURE.md)）・複数端末/共有のオフライン同時編集・D1 履歴回収（[Issue #17](https://github.com/kenshiro41/veylo/issues/17)）と衝突すること）。VAK・鍵配布の機密性を扱う [Issue #12](https://github.com/kenshiro41/veylo/issues/12) とは異なり鮮度・可用性の境界であるため、仕様明示とマニフェスト認証付き暗号化バックアップ（`createBackup` / `verifyBackup`）の保持・案内で対応します。再評価は、利用者保持バックアップに依存せず初回端末の履歴鮮度を製品要件へ含める場合に限り、配信 JS の独立完全性境界および外部証人または帯域外状態ダイジェスト照合と併せて検討します。

## 過去のセキュリティ監査と未解決事項の管理

- 2026-11-17 時点の監査結果（SA-01 〜 SA-05）は [旧監査報告（固定コミット）](https://github.com/kenshiro41/veylo/blob/c9ca579266c958dcc8a28c8bd10702d1aaedbefb/docs/SECURITY_AUDIT.md) に保存されています。これは当時のコード・検証条件に対する報告であり、現行版に未修正の欠陥が残るという意味ではありません。SA-01（認可失効競合）、SA-02（不正 GCM 同期復旧）、SA-03（`userHandle` 照合）、SA-05（未認証添付キャッシュの検証・隔離・復旧）には現行コードに回帰テストと検証経路があり、最新の成否はテスト再実行で判定します。
- 未完了の改善・検証課題は [GitHub Issues](https://github.com/kenshiro41/veylo/issues) を正本として管理し、本書には重複列挙しません。CRDT 入力のテスト範囲は [VERIFICATION.md](VERIFICATION.md#テストの役割とツール選定) を参照してください。

## 検証と旧データ互換

- **自動検証**: Web Crypto / VAK・PRF HKDF ラップ / ローカル WebAuthn 署名検証 / 厳格条件付きオフライン PRF 解除 / recovery / rotation / 改ざん / backup・旧形式移行を Vitest + Chromium で検証します。実 IndexedDB を使った同期・応答消失後再試行・送信中編集・競合・カーソル / revision replay を検証し、Playwright の仮想認証器でローカルおよび同期保管庫の Passkey 操作・端末承認・失効・認可・CSRF・UI・本番 PWA オフライン再読み込みを検証します。
- **依存監査と公開前要件**: `bun audit` は実行日時点の既知アドバイザリ確認であり、未知脆弱性や暗号設計の安全性証明ではありません。依存パッケージのバージョン固定と制約はルートの `package.json` と `bun.lock` で管理します。実機 Passkey・複数ブラウザ・Cloudflare 本番設定の検証と独立レビューは公開前に別途必要です。
- **旧パスワード管理データ互換**: 旧パスワード管理機能の鍵と暗号文は既存バックアップの復旧キー経由での読み込み・Passkey-First 移行に限って互換性を保持します。旧 Vault の削除・再解釈や旧アイテムのメモ表示は行いません（移行前に複製済みの旧暗号文・バックアップへは遡及適用しません）。

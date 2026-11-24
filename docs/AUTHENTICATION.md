# 認証・保管庫・復旧

## 操作

| 状況                             | 操作                                                                                                                                                                                                                                                                                                                    |
| -------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ローカル保管庫を作る             | 「新しく始める」から「この端末だけで使う」を選び、マスターパスワードを設定して復旧キーを保管する                                                                                                                                                                                                                        |
| 同期する保管庫を作る             | 「新しく始める」から「複数の端末で使う」を選び、復旧キーを保管してパスキーを登録する（PRF 対応・非対応の両方で利用可能）                                                                                                                                                                                                |
| 既存アカウントに新端末でログイン | 初回画面の「既存アカウントでログイン」からパスキーでサインインする                                                                                                                                                                                                                                                      |
| この端末で開く                   | ローカル保管庫はマスターパスワードを入力する。同期する保管庫は、有効なセッション維持中なら「保管庫のロックを解除 → パスキーで解除」（`/api/auth/reauth/*` で既存セッションを維持したまま PRF または端末鍵共有で復号）、セッション未確立・失効時は「保管庫にログイン → パスキーでログイン」を選ぶ                        |
| 新しい端末を承認する             | 既存の承認済み端末（保管庫を開いた状態）に WebSocket で届くアプリ内通知バナーを開き、新端末の16桁の確認コードと一致することを確認したうえでパスキー再認証で承認（または拒否）する。オフライン等で通知が届かない場合は「アカウントと端末」の確認コード入力や `#approve-device=<id>.<fingerprint>` 承認リンクも利用できる |
| 承認済み端末がすべて使えない     | 新端末の承認待ち画面「承認済み端末が使えない場合」から、直近の Passkey 認証と256ビット復旧キーによる2要素復旧で新端末を承認し、必要に応じて他の端末を一括失効する                                                                                                                                                       |
| オフラインで開く                 | ローカル保管庫はパスワードで開く。同期保管庫は「別の方法を使用 → アクセスを回復する」から、端末内の保存済みデータを復旧キーで開く                                                                                                                                                                                       |
| 予備のパスキーを追加する         | 「アカウントと端末 → パスキーを管理」からパスキー名（任意）を入力して追加する。追加時はパスワード・復旧キー不要（PRF 非対応の端末固有 Passkey もログイン用として追加可能）                                                                                                                                              |
| 失ったパスキーを取り消す         | 「パスキーの一覧を表示」から失効する（最後の1つは不可）。取り消したパスキーで作成したセッションのみ終了し、端末承認や他パスキーのセッションは維持される                                                                                                                                                                 |
| 既存アカウントの復旧認証を有効化 | 移行前からパスキー同期済みのアカウントは、「パスキーを管理 → 全端末喪失時の復旧を有効化」から復旧キーを確認し Ed25519 復旧公開鍵を一度だけ登録する                                                                                                                                                                      |

承認画面は `/api/devices/socket`（WebSocket、`pending` 端末へは承認結果のみを通知し保護データは配信しない）で結果を待ち受け、画面復帰・再接続時や「端末の承認を確認する」でも即座に照合できます。初回ログイン時の Passkey 一時証明の有効期限（5分）が切れた後に承認された場合は、パスキーまたはマスターパスワードでの再解除を案内します。承認が確認できるまで鍵束・同期・添付取得などの保護 API（`/api/me`・`/api/logout`・`/api/devices/socket`・`/api/devices/recover/*` を除く）は `403 DEVICE_APPROVAL_REQUIRED` で拒否されます。他人の共有ワークスペースに参加する招待リンクは「ワークスペースへの招待」モーダルとして独立しており、自身が所有するワークスペースの招待リンクを別アカウント参加用と誤って開いた場合は、既存アカウントでのログインを案内して拒否します。

## 概念とデータモデル

アカウントと端末・認証手段を明確に分離し、1ユーザーに複数の Passkey・端末・セッション・鍵共有を紐付けます。

- **User (`users`)**: 永続的な `id`、暗号化鍵束 `bundle` / `bundleVersion`、復旧用 Ed25519 公開鍵 `recoveryPublicKey`、アクセス鍵世代 `accessKeyVersion` を保持します。
- **Credential (`passkeys`)**: WebAuthn 公開鍵、counter、transports に加え、任意の表示名 `name`、Passkey 種別 `deviceType`（`singleDevice` / `multiDevice`）、`backedUp`、`lastUsedAt` を保持します。`credentialId` だけで物理端末を識別しません。
- **Device (`devices`)**: 端末・ブラウザプロファイル単位のレコード（`status`: `pending` / `approved` / `revoked` / `rejected`）。1年間の端末 Cookie（SHA-256 ハッシュのみ保存）に加え、端末鍵の `signPublicKey`（ECDSA P-256 SPKI）、`encryptPublicKey`（ECDH P-256 SPKI）、`keyFingerprint`（`SHA-256(veylo binding transcript)`）、`approvedAt`、`approvedByDeviceId` を保持します。
- **Session (`sessions`)**: `userId`・`deviceId`・`credentialId` に束縛された7日間のセッション（SHA-256 ハッシュのみ保存、再認証タイムスタンプ `reauthAt` は5分間有効）。リロード時は `/api/me` で既存セッションを復元し、ロック済み保管庫の解除（`/api/auth/reauth/*`）と新規ログイン（`/api/auth/login/*`）を分離しています。
- **Turnstile（Bot対策）**: 未認証の登録・ログイン（`/api/auth/register/*`・`/api/auth/login/*`）、匿名リクエスト、および `/api/turnstile/status` に1時間有効な署名付き HttpOnly Cookie（`veylo_human`）を要求します。検証済みの有効セッションを持つ通常 API・同期・再認証・WebSocket 接続では Turnstile を再要求せず、セッション検証・端末承認・直近5分再認証・CSRF 検証・Rate Limiter で防御します。
- **自動ロック**: 既定は5分間の無操作で自動ロックし、「設定とセキュリティ → セキュリティと復旧」から 5分 / 15分 / 30分 を選択できます（無効化不可、非機密設定 `veylo-auto-lock-minutes` のみ `localStorage` 保存）。鍵は平文で永続化せず、`pagehide` / BFCache 復元時は当該タブのみロックして他タブの編集を中断しません。
- **Vault Access Key (VAK) と端末別鍵共有 (`device_key_grants`)**: パスキー方式（`kdf: null`）の保管庫ではランダムな256ビット `VAK` が現行・過去 VMK をラップし、`VAK` 自体は (a) 256ビット復旧キー、(b) 0個以上の PRF 対応パスキー鍵、(c) 承認済み端末ごとの署名付き ECDH 鍵共有 `device_key_grants` で保護されます。

## 暗号・端末認証・鍵共有フロー

### WebAuthn と端末証明 (`deviceProof`)

Worker の使い捨て challenge（`auth_challenges`、有効期間5分、`DELETE RETURNING` で1回消費）は用途（`register` / `login` / `reauth` / `add-passkey` / `device-grant` / `device-recover` / `device-enroll` / `register-recovery`）とユーザー・セッション・対象端末に束縛されます。SimpleWebAuthn で署名・Origin・RP ID・User Verification・`userHandle`・counter CAS を検証します。

クライアントはブラウザ内の IndexedDB (`db.meta` の `"deviceIdentity"`) に **非 extractable** な P-256 ECDSA 署名鍵ペアと P-256 ECDH 鍵交換ペアを生成・保持します。登録・ログイン・再認証・鍵共有受取・2要素復旧・復旧公開鍵登録の各操作では、サーバーが発行したワンタイム challenge を含む `deviceProofTranscript` に端末の ECDSA 秘密鍵で署名した `deviceProof` を送信し、サーバーは公開鍵・フィンガープリントと署名を検証します。

### PRF 有無を問わないパスキー作成・解除と端末間鍵共有

1. **PRF 対応環境**: 登録・ログイン時に用途ラベル付き PRF（32バイト）から HKDF-SHA-256 で AES-256-GCM 鍵を導出し、パスキー用の `VAK` ラップを開封します。あわせて自端末用の `device_key_grants` を生成して保存するため、以後は端末鍵による鍵共有でも解除できます。生の PRF バイトは導出直後にゼロ化し、サーバーには `clientExtensionResults: {}` として一切送りません。 [WebAuthn Level 3 §10.1](https://www.w3.org/TR/webauthn-3/#prf-extension)・[RFC 5869](https://www.rfc-editor.org/rfc/rfc5869)
2. **PRF 非対応環境・端末固有 Passkey**: PRF が得られない場合も、256ビット復旧キーによる `VAK` ラップ（`passkeyAccess.recovery`）と承認済み端末用の自己 `device_key_grants` によって同期保管庫の作成・ログイン・解除が可能です。予備 Passkey の追加時も、解放済みセッションがメモリ内で非 extractable な一時 AES-GCM 鍵で封印保持する `sealedVak` を使って（復旧キーの再入力なしで）新しい PRF 対応 Passkey 用ラップを追加し、PRF 非対応の端末固有キーはログイン用 Passkey（`unlocks: false`）として登録します。
3. **新端末の承認と鍵共有（ECDH + ECDSA）**:
   - 新端末で既存 Passkey によりログインすると `status = "pending"` の新規端末と非 extractable な ECDSA/ECDH 端末鍵が生成され、公開鍵の連結ハッシュから16文字の確認コード（紛らわしい文字を除いた Base32 風 `XXXX-XXXX-XXXX-XXXX`）と `#approve-device=<deviceId>.<fingerprint>` リンクが表示されます。
   - 保管庫を開いた承認済み端末は、まずサーバー提示の `(targetId, signPublicKey, encryptPublicKey)` から `deviceBindingTranscript` の SHA-256 フィンガープリントを再計算し、サーバー提示の `keyFingerprint`（および承認リンクの `fingerprint`）と入力された確認コードとの一致を検証します。そのうえで Passkey 再認証を行い、一時 ECDH P-256 鍵ペアを生成して新端末の `encryptPublicKey` と ECDH + HKDF-SHA-256（salt: `"veylo:device-grant:1"`、AAD である `deviceGrantAAD` に grant ID・ユーザーID・承認者種別・承認者公開鍵・双方の端末ID・送信先公開鍵・`accessKeyVersion` を固定）で AES-256-GCM 鍵を導出し、`VAK` をラップしたうえ承認側端末の ECDSA 秘密鍵で `deviceGrantSignTranscript` に署名して `/api/devices/:id/approve` へ送信します。
   - サーバーは確認コード由来の `targetKeyFingerprint`・承認者セッションと承認済み端末の一致・承認者の登録済み `signPublicKey`・署名を検証し、DB トランザクションで `devices.status = 'approved'` と `device_key_grants` を確定します。
   - 新端末は承認確認後、`/api/devices/grant/options` → `/api/devices/grant/claim` で `deviceProof` を提示して暗号化 `grant` を受け取り、自身の `deviceId` / 公開鍵・期待する `accessKeyVersion`・（自己 Grant の場合はローカルの `signPublicKey` ピン留めを含む）承認者公開鍵による署名検証と自身の ECDH 秘密鍵による復号を経て `VAK` を復元し、既存メモを復号して同期・WebSocket 接続を開始します。

### 独立した失効・VAK ローテーション・2要素復旧

- **端末失効と拒否**: `pending` 端末は `reject`（拒否済み、`rejected`）で即座にセッション・鍵共有を削除できます。承認済み端末の `revoke` は最後の承認済み端末でないことを DB 更新条件で保証し、該当端末のセッションと `device_key_grants` を削除します。既に失効・拒否された端末 Cookie での再ログイン時はサーバーが旧 Cookie を無効化し、新しい `pending` 端末を発行します（既存の失効状態は不変）。
- **Passkey 失効の独立性**: `/api/auth/passkeys/:id/revoke` はアカウントに2個以上 Passkey が残る場合に削除でき（PRF ラップが0個になっても `recovery` と `device_key_grants` が残るため許可）、`sessions.credential_id` が削除対象と一致するセッション（および移行前の `credential_id IS NULL` セッション）のみを終了します。同一端末の承認状態や他 Passkey のセッションは維持されます。
- **VAK ローテーション (`accessKeyVersion + 1`)**: `VaultLifecycle.rotate`（`rotateVaultWithNewAccessKey`）によるメモの VMK ローテーション時には新しいランダムな `VAK` と新世代の個人 `notes` `VMK` を生成して `accessKeyVersion` と個人 `vault.keyVersion` を1つずつ進め、過去 VMK を含む `master` ラップを新 `VAK` で再ラップしたうえ、現存する全 `approved` 端末向けの新しい署名付き `device_key_grants` を一括生成して `/api/keys` の CAS 更新と同一バッチで旧バージョンの `device_key_grants` を削除します。他端末は鍵更新の同期後にロックされ、パスキー再ログイン（新 `credentials` に含まれない PRF パスキーでも新世代 `device_key_grants` へ自動フォールバック）で新鍵束・新 `VAK` を取得した後に未送信の編集・添付を新世代鍵で再暗号化して同期します。なお `POST /api/keys` および DB 層は `VAK` のみの更新も許容しますが、端末失効と連動したローテーション導線は #11 で扱います。
- **全端末喪失時の2要素復旧**: 承認済み端末が利用できない場合、ユーザーは 256ビット復旧キーから HKDF で決定論的に導出した Ed25519 秘密鍵で `deviceRecoveryTranscript`（challenge・`userId`・新端末 ID・公開鍵・`revokeOtherDevices` フラグを含む）に署名し、直近の Passkey 再認証済み `pending` セッションと端末 `deviceProof` を併せて `/api/devices/recover/verify` へ送信します。サーバーは Ed25519 公開鍵と `deviceProof` を検証し、新端末の承認と必要に応じた他端末・他セッション・他鍵共有の一括失効を1バッチで確定します。その後、新端末は復旧キーで `VAK` を復号して全メモを開き、自己署名（`approverKind: "recovery"`）付きまたは自端末署名付きの `device_key_grants` を保存します。

## 既存ユーザー・既存データの移行と後方互換性

1. スキーママイグレーション `packages/db/migrations/0007_sweet_tattoo.sql` は `device_key_grants` テーブルの追加と `users`・`devices`・`passkeys`・`sessions` への列追加を行います（`users.access_key_version` は既定値 `1`、`passkeys.name` は既定値 `''`、`passkeys.backed_up` は既定値 `0`、`devices` 鍵列と `recovery_public_key` と `sessions.credential_id` は nullable）。
2. 旧バージョンから登録済みの承認済み端末は初回ログイン・再認証時に自動で非 extractable ECDSA/ECDH 端末鍵ペアを生成して1度だけ `/api/auth/{login,reauth}/verify` で登録（`enrollDeviceKey`）します。
3. クラウド同期登録（`/api/auth/register/verify`）は常に `VAK`（`kdf: null`・`passkeyAccess`）・`recoveryPublicKey`・自己 `DeviceKeyGrant` を必須とし、端末承認（`/api/devices/:id/approve`）も常に `targetKeyFingerprint` と署名付き `DeviceKeyGrant` を必須とします（`keyFingerprint === null` 端末の無検証承認フォールバックやパスワード保護のままのクラウド同期登録は廃止済み）。ローカル専用（「この端末だけで使う」）からクラウド同期を有効化する際は「パスキーを設定して同期」で `VAK + DeviceKeyGrant` へ移行し、移行前にクラウド同期していた旧パスワード方式（`kdf !== null`）の保管庫は「アカウントと端末」から復旧キーを入力して「パスキーだけで開けるようにする」を実行して移行します。移行後はパスワード方式へのダウングレードをサーバー・クライアント双方で拒否します。

## 脅威と残る制約

| 脅威                                  | 現在の境界                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| フィッシング、偽 RP、challenge 再利用 | Origin・RP ID・使い捨て challenge・WebAuthn 署名・ユーザー検証・所有者の照合を継続                                                                                                                                                                                                                                                                                                                                              |
| XSS / 配信元の侵害                    | 復号・解除中の JavaScript は同一オリジンから `VAK` / VMK / 平文や非 extractable 鍵の署名結果を利用可能。CSP と配信経路の保護を継続                                                                                                                                                                                                                                                                                              |
| 端末 ID の偽装・承認すり替え          | `deviceProof`（ECDSA P-256）で端末鍵の所有を検証し、承認側は公開鍵から再計算したフィンガープリントと16文字の確認コード／承認リンクを照合してから承認者種別・公開鍵を含む AAD と署名付き ECDH `device_key_grants` を交換する。未初期化の新端末への偽保管庫提示やローテーション時の端末一覧偽装（トラストアンカー未実装）は [SECURITY.md](SECURITY.md#devicekeygrant-の信頼連鎖とサーバー侵害時の保証範囲) の対象外として区別する |
| 復旧手段による乗っ取り                | `recoveryPublicKey` には秘密を混ぜず Ed25519 公開鍵のみ保存し、2要素復旧は直近5分以内の Passkey 再認証済みセッション + Ed25519 署名 + `deviceProof` をすべて必須とする                                                                                                                                                                                                                                                          |
| 不正な追加・削除・鍵差し替え          | 直近再認証・承認状態・`bundleVersion` CAS・`accessKeyVersion` 一致検査を D1 バッチ内で確定し、既存復旧経路（`preservesRecoveryKeys`）の欠落を拒否                                                                                                                                                                                                                                                                               |
| 失効済み端末のローカルデータ          | 失効時点でセッションと `device_key_grants` を削除して以後の接続・鍵配布・sync を遮断するが、失効前に端末へ保存済みの暗号文・キャッシュや取得済み平文を遠隔消去することはできない                                                                                                                                                                                                                                                |
| オフライン解除                        | 保存済み暗号文の復旧キーによるローカル復号のみ許可し、Passkey ログインや端末承認状態の更新はオンラインに限定する                                                                                                                                                                                                                                                                                                                |

WebAuthn PRF はブラウザー・OS・認証器実装に依存します。Veylo は能力フラグだけに頼らず毎回の PRF 結果と AES-GCM 鍵の一致を検証し、PRF が利用できない環境では復旧キーおよび署名付き `device_key_grants` によって安全にフォールバックします。

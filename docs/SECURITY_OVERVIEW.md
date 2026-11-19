# セキュリティのしくみ

この文書は、Veylo の E2EE、Passkey 認証、端末承認、およびアプリケーションの防御を概観します。現行実装の読み解きであり、独立した暗号監査や安全性の保証ではありません。詳細な脅威モデル、形式、互換性、制約は [SECURITY.md](./SECURITY.md) を参照してください。

## まず押さえること

- メモの暗号化・復号はブラウザー内で行い、サーバーには暗号文とラップされた鍵を保存します。
- Passkey はアカウントへのログインと再認証に使います。メモを復号する鍵ではありません。
- 新しいブラウザーは、Passkey でログインしただけでは同期できません。既存の承認済み端末から承認される必要があります。
- 暗号化しても、アカウントやレコードの識別子、サイズ、更新時刻などのメタデータは隠れません。
- 解除中の端末や、その端末へ配信されるアプリ自体が侵害された場合、E2EEだけでは平文を守れません。

## E2EE: 鍵とデータの流れ

マスターパスワードから作る鍵と、別に生成する復旧キーが、それぞれ Vault のデータ鍵を包みます。Vault のデータ鍵はアイテムごとの鍵を包み、アイテムごとの鍵で本文を暗号化します。

```mermaid
flowchart TD
  PASSWORD[マスターパスワード] --> KDF[Argon2id + salt]
  KDF --> KEK[KEK]
  RECOVERY[ランダムな復旧キー] --> RK[復旧用の鍵]
  VMK[ランダムな Vault 鍵 VMK]
  KEK -->|AES-GCM でラップ| MASTERWRAP[マスター用ラップ鍵]
  RK -->|AES-GCM でラップ| RECOVERYWRAP[復旧用ラップ鍵]
  MASTERWRAP -.-> BUNDLE[ラップ済み鍵束]
  RECOVERYWRAP -.-> BUNDLE
  VMK -->|アイテム鍵をラップ| ITEMKEY[アイテムごとの鍵]
  ITEMKEY -->|本文を暗号化 / 復号| DATA[メモ本文]
  ITEMKEY -.-> ITEMCIPHER[アイテム鍵ラップ + 本文暗号文]
  BUNDLE -.-> SERVER[サーバー / D1]
  ITEMCIPHER -.-> SERVER
  DATA -->|解除中だけ利用| BROWSER[ブラウザー内のメモリ]
```

### 暗号化・保存

1. 初回設定時にブラウザーがランダムな Vault 鍵（VMK）と復旧キーを生成します。
2. マスターパスワードから Argon2id で鍵暗号化鍵（KEK）を導出します。KEK と復旧キーは、それぞれ独立に VMK をラップします。
3. アイテムの保存ごとにランダムなアイテム鍵を作り、本文を AES-GCM で暗号化します。アイテム鍵は VMK でラップします。
4. IndexedDB とサーバーには、暗号化されたアイテムやラップ済みの鍵を保存します。オンライン時の同期も暗号文を送ります。

暗号文には形式バージョン、ランダムな IV、暗号データが含まれます。AES-GCM の追加認証データ（AAD）に用途、Vault / アイテム ID、リビジョン、鍵バージョンなどを結び付け、別用途・別レコードへのすり替えを検出します。添付ファイルも専用鍵を使って同様に暗号化します。

### 解除・鍵の変更

- 解除時はローカルまたは同期した鍵束を読み、入力されたマスターパスワード（または復旧キー）から VMK を復号します。その後、アイテムをブラウザー内で復号します。
- KEK と VMK は非 extractable な `CryptoKey` として扱い、一時的な raw key バイト列は利用後にゼロ化します。ロック時には鍵参照と復号済み画面状態を破棄します。ただし JavaScript の文字列や GC のメモリ消去までは保証できません。
- マスターパスワードの変更は、新しい KEK で既存の VMK を包み直す操作です。本文の全再暗号化とは異なります。
- Vault 鍵のローテーションでは新しい VMK を作り、アイテムを新しい鍵で再暗号化します。履歴やオフライン端末のため旧鍵は保持されるため、過去に取得されたデータを遠隔消去するものではありません。

## Passkey と端末承認

Passkey/WebAuthn は「誰がアカウントへログインしているか」を確かめます。E2EE の鍵導出とは別の仕組みです。

```mermaid
sequenceDiagram
  participant B as ブラウザー
  participant A as API
  participant DB as D1
  participant O as 既存の承認済み端末

  B->>A: WebAuthn 登録 / 認証 options を要求
  A->>DB: 有効期限・目的に結び付けた challenge を保存
  A-->>B: challenge と options
  B->>B: 認証器でユーザー検証・署名
  B->>A: 署名応答
  A->>DB: challenge を一度だけ消費
  A->>A: challenge / Origin / RP ID / 署名等を検証
  A->>DB: Passkey 公開鍵・認証情報を照合
  A-->>B: セッション Cookie と端末状態
  Note over B,DB: 初回登録端末は承認済みとして開始
  Note over B,DB: 新しいブラウザーでのログインは通常 pending
  B->>O: 端末 ID を提示
  O->>A: 再認証後、一致する pending 端末を承認
  B->>A: 承認後に鍵束・暗号文を同期
  B->>B: マスターパスワードまたは復旧キーでローカル解除
```

- WebAuthn の challenge は短時間で失効し、検証前に一度だけ消費されます。サーバーは期待する Origin / RP ID、ユーザー検証、署名と認証器カウンターを確認します。
- ログインセッション Cookie と端末認識 Cookie は別々のランダムトークンです。DB にはトークンそのものではなくハッシュを保存します。Cookie は HttpOnly / SameSite=Strict とし、本番 HTTPS では Secure 属性も付けます。
- 新しい端末は Passkey 認証の後も `pending` です。既存の承認済み端末が画面に表示された端末 ID と完全一致する端末を承認すると、同期 API を利用できます。失効した端末は再ログインだけでは復活せず、再承認が必要です。
- 重要な鍵変更や端末操作は、最近の Passkey 再認証を要求します。復旧キーは Vault の復号用であり、Passkey を失った場合のサーバーログイン手段ではありません。

> **Passkey は VMK を包む鍵ではありません。** Passkey が保護するのはサーバー上のアカウント操作です。Vault の復号にはマスターパスワードまたは復旧キーが別途必要です。

### ログイン処理を順に追う

```mermaid
sequenceDiagram
  participant B as ログインするブラウザー
  participant A as API
  participant DB as D1

  B->>A: /auth/login/options
  A->>DB: challenge、端末ID、指定されたアカウントIDを保存
  A-->>B: WebAuthn options + challenge Cookie
  B->>B: Passkeyで認証
  B->>A: /auth/login/verify + 署名応答
  A->>DB: challenge Cookieをハッシュ照合し一度だけ消費
  A->>DB: credential IDから公開鍵を取得
  A->>A: userHandle / challenge / Origin / RP ID / 署名を検証
  A->>DB: counterを比較更新
  A->>DB: 端末Cookieを照合し、必要なら端末をpendingで登録
  A->>DB: 同じブラウザーの旧sessionを削除し、新sessionを作成
  A-->>B: session Cookie + 端末ID + approved状態
  B->>A: 承認済みなら /keys・同期API
  Note over B,A: pending端末は /me と logout 以外の保護APIを使えない
```

1. ブラウザーは `/auth/login/options` を要求します。ローカルの保管庫またはアカウントがある場合は、そのアカウントIDを送ります。API は `login` 用の challenge にこのIDを記録し、5分間有効なランダムの challenge Cookie を返します。
2. ブラウザーが discoverable Passkey で認証し、署名応答を `/auth/login/verify` へ送ります。API は Cookie のハッシュと目的を照合して challenge を一度だけ消費し、credential ID から登録済み公開鍵を取得します。
3. API は userHandle が credential の所有者と一致すること、challenge、正確な Origin、RP ID、ユーザー検証と署名を検証します。認証器カウンターは以前の値との比較更新（CAS）を行い、競合した認証は再試行を要求します。
4. 指定されたアカウントとパスキーの所有者が異なる場合、API は現在の端末 Cookie とセッションを保持したままログインを拒否します。ログインを続ける場合は、端末 Cookie をそのアカウントの端末トークンと照合します。認識済み端末が `approved` なら承認状態を維持します。Cookie がない・一致しない・端末が `revoked` の場合は新しい端末として登録し、状態を `pending` にします。既知の `pending` 端末は承認待ちのままです。
5. ログイン成功時にはセッションを作成します。同じブラウザーから旧 session Cookie が送られた場合、その session だけを置き換えます。別ブラウザーの session は別の Cookie を持つため、この処理では削除されません。

session Cookie は7日間、端末認識 Cookie は365日間有効です。いずれも独立したランダムトークンで、D1 にはトークン本体ではなく SHA-256 ハッシュを保存します。端末 Cookie がなくなれば、同じブラウザーであっても新しい端末として承認が必要になります。

### 複数端末で使い始める手順

1. **新しいブラウザーで既存アカウントにログインする。** 「パスキーでログイン」を選び、既存アカウントの Passkey をその端末から利用できる状態にします。プラットフォーム間で同期された Passkey、または認証器が提供するクロスデバイス認証を使える場合があります。これは Passkey の認証器・ブラウザー側の機能であり、Veylo が端末間で Passkey 秘密鍵をコピーするものではありません。
2. **既存の承認済み端末で新しい端末を承認する。** 新端末の端末管理画面に表示された承認ID全体を、既存端末の設定画面へ入力します。ID が完全一致した場合だけ「承認」が有効になります。承認操作の直前に既存端末上で Passkey 再認証を行います。
3. **新端末で承認状態を確認する。** 新端末は `/me` で `approved` になったことを確認します。承認前は `/keys`、同期、添付などの保護 API は拒否されます。pending 端末からできるのは自身の状態確認とログアウトです。
4. **鍵束を同期してローカルで Vault を解除する。** 承認後の同期で新端末は暗号化された鍵束と暗号文を取得し、鍵束を IndexedDB に保存します。初めて鍵束を取得した端末はロック状態になるため、利用者がマスターパスワードまたは復旧キーを入力してローカルで VMK を復号します。パスワードや平文の VMK が端末間で送られるわけではありません。
5. **その端末から通常の同期を行う。** 以降は各端末が同じアカウントに属する独立した session として同期します。ローカル保管庫が別アカウントに結び付いている場合、アカウント不一致として接続を中止します。別アカウントを使う場合は、別ブラウザープロファイルを利用してください。

| ログイン時の状態 | サーバーの動作 | ログイン後 |
| --- | --- | --- |
| 同じブラウザーに有効な approved 端末 Cookie がある | 登録済み端末を再利用 | 追加承認なしで同期可能 |
| 初めてのブラウザー、Cookie 消去、または端末 Cookie が一致しない | 新しい端末を `pending` で登録 | 承認されるまで鍵・同期データへアクセス不可 |
| 端末が失効済み | 古い失効状態は戻さず、新しい `pending` 端末として登録 | 既存の承認済み端末から改めて承認が必要 |
| Passkey 認証は成功したが端末が pending | session は作成するが、保護 API を拒否 | 承認後に鍵束を取得してローカル解除 |

既存端末側の承認 API も、同じアカウントの承認済み session、直近の Passkey 再認証、`pending` 状態からの遷移をサーバーで確認します。端末IDの一致入力は、OS名や表示名の取り違えを防ぐための UI 上の確認であり、認証そのものの代替ではありません。

この実装の新規登録フローはアカウントと最初の Passkey を作るもので、既存アカウントへ別 credential を追加登録する手順とは異なります。アカウントがすでに存在すると初回登録は拒否されます。新端末は既存 Passkey でログインしてください。

### ログアウト・端末失効・全セッション終了の違い

- **このブラウザーをログアウト:** このブラウザーの session を削除します。端末の承認状態は保持されるので、同じ端末 Cookie が残っていれば次回の Passkey ログイン後に承認済みとして戻れます。
- **端末を失効:** その端末の承認状態を `revoked` にし、端末に結び付いた session を削除します。再ログインしても新しい pending 端末となり、再承認が必要です。最後に残る承認済み端末は失効できません。
- **すべての session を終了:** 直近の Passkey 再認証後に、そのアカウントの session を削除します。端末の登録・承認状態や Passkey は削除しないため、承認済み端末では再ログインできます。

## 何が隠れ、何が見えるか

| データ | サーバーからの見え方 |
| --- | --- |
| メモ本文、タイトル、ページ内容 | 暗号文。通常の API 処理では平文として扱わない |
| 添付ファイルの内容 | 暗号文 |
| VMK | マスターパスワード由来の KEK または復旧キーでラップされた状態 |
| Passkey | credential ID、公開鍵、カウンターなど。秘密鍵は認証器側 |
| アカウント・アイテム・Vault の識別子 | 見える |
| レコードのサイズ、更新時刻、削除状態、同期の発生 | 外側の転送・保存情報から見える場合がある |

したがって E2EE は「サーバーに一切情報が見えない」という意味ではありません。サーバーは同期、認可、保存のためのメタデータを扱います。

## E2EE を補うサーバー・ブラウザー防御

暗号化だけでなく、暗号文の取り違えや未承認アクセスを防ぐため、複数の防御を重ねています。

| 層 | 主な仕組み |
| --- | --- |
| API リクエスト | JSON 入力をスキーマ検証し、変更要求では正確な Origin、専用ヘッダー、JSON Content-Type を確認 |
| セッション / 端末 | 有効なセッション、端末の承認・失効状態、必要な場合は最近の再認証を確認 |
| DB / 同期 | 所有者条件、鍵バージョン、CAS、リビジョンや mutation ID を検証。再送・競合・巻き戻しを検出 |
| HTTP / ブラウザー | CSP、HSTS（本番）、`no-store`、`no-referrer`、フレーム禁止などのセキュリティヘッダー |
| 運用 | サイズ上限、レート制限、秘密や入力内容を含めない固定エラー記録 |

WebSocket によるページ同期も、接続時だけでなく送信・配信時に認証と端末状態を確認します。サーバーは暗号文を中継・保存し、本文を平文に戻す役割を持ちません。

## 保護の境界と注意点

- 解除中のブラウザー、拡張機能、OS、または同一オリジンで実行される悪意ある JavaScript が侵害されると、鍵の利用や表示中の平文を盗まれる可能性があります。
- Web アプリの配信元とビルド・依存関係は信頼境界です。E2EE や CSP だけで、悪意あるアプリ更新の配信を防ぐことはできません。
- サーバーからの暗号文の差し替えは認証タグや AAD 等で検出できますが、サーバーがデータを隠す・削除することや、初めて使う端末に未見の古い履歴を見せることを完全に証明・防止するものではありません。完全な透明性ログや外部チェックポイントは実装されていません。
- 端末や復旧キーを失ったときに備え、復旧キーと暗号化バックアップを安全な場所に保管してください。マスターパスワードと復旧キーの両方を失うと、サーバーが代わりにメモを復号することはできません。
- 端末を失効しても、過去にその端末へ同期済みの暗号文や、利用者が保持する鍵・平文を遠隔消去することはできません。

## 実装を追う

| 領域 | 主な実装 |
| --- | --- |
| 鍵導出、VMK、アイテム・添付の暗号化 | [`packages/crypto/src/index.ts`](../packages/crypto/src/index.ts)、[`primitives.ts`](../packages/crypto/src/primitives.ts) |
| ブラウザーでの作成・解除・ロック | [`vault-lifecycle.client.ts`](../apps/web/src/application/vault-lifecycle.client.ts) |
| Passkey のブラウザー通信 | [`passkeys.client.ts`](../apps/web/src/application/passkeys.client.ts) |
| WebAuthn 検証、challenge、セッション | [`auth-routes.ts`](../apps/api/src/auth-routes.ts)、[`auth/index.ts`](../packages/auth/src/index.ts) |
| Cookie、Origin、API ミドルウェア | [`context.ts`](../apps/api/src/context.ts)、[`apps/api/src/index.ts`](../apps/api/src/index.ts) |
| 端末承認の画面 | [`devices.client.tsx`](../apps/web/src/ui/devices.client.tsx) |
| 鍵束取得、アカウント照合、承認状態の反映 | [`vault-account.client.ts`](../apps/web/src/application/vault-account.client.ts)、[`vault-sync.client.ts`](../apps/web/src/application/vault-sync.client.ts) |
| 端末・session の保存、承認、失効 | [`accounts.ts`](../packages/db/src/accounts.ts)、[`account-routes.ts`](../apps/api/src/account-routes.ts) |
| 詳細な脅威モデル・暗号形式 | [`SECURITY.md`](./SECURITY.md) |
| モジュール境界・保存と同期の構成 | [`ARCHITECTURE.md`](./ARCHITECTURE.md) |

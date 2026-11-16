# セキュリティ設計

## 脅威モデル

サーバー / R2 / D1 / ローカル永続ストアの内容を取得しても、マスターパスワードまたは復旧キーなしで本文を復号できない構成です。サーバーには暗号文、ラップ済み鍵、Passkey 公開鍵と同期 / 認証メタデータが見えます。ID、Vault 種別、サイズ、更新日時、削除、端末、アクセス頻度は隠しません。

解除中の同一オリジン JavaScript、侵害されたブラウザ / 拡張機能 / OS、メモリや画面を読める攻撃者は保護対象外です。悪意あるアプリ配信サーバーによる新しい JavaScript の配布も、Web アプリの E2EE 自体では防げません。

## 暗号形式 v1

| 用途          | 方式                                                                                 |
| ------------- | ------------------------------------------------------------------------------------ |
| KEK           | Argon2id、salt 16 bytes、memory 65536 KiB、iterations 3、parallelism 1、出力32 bytes |
| VMK           | notes Vault 用に CSPRNG で生成した32 bytes                                           |
| Item Key      | リビジョンごとに新しく生成する32 bytes                                               |
| 暗号 / ラップ | AES-256-GCM、IV 12 bytes、tag 128 bits、用途別 AAD                                   |
| 復旧キー      | CSPRNG 32 bytes、base64url。独立した鍵で VMK をラップ                                |

暗号 envelope は `{v:1, iv, data}`。`data` は GCM tag を含みます。AAD は JSON 配列で順序を固定し、`veylo` / 形式バージョン / 用途 / Vault・Item ID / revision / 鍵バージョン / 更新日時 / tombstone を結合します。VMK ラップでは鍵束ID、Vault ID、バージョン、master / recovery を結合。IV は毎回新しく生成し、ラップと本文を別の用途に束縛します。

VMK と KEK は非 extractable な CryptoKey としてメモリに持ちます。raw key の一時 Uint8Array は使用後にゼロ化し、ロック時に参照と復号済み UI を破棄します。JavaScript の文字列や GC に対する確実なメモリ消去は保証できません。

マスターパスワード変更は新 salt と新 KEK で現行 / 過去 VMK を再ラップし、本文を再暗号化しません。復旧キーでも同じ変更が可能です。VMK ローテーションでは新 VMK を生成し、現在のメモ Vault の全アイテムを再暗号化します。過去の VMK は暗号化履歴 / 既存添付 / オフライン端末のためにラップした状態で保持します。既に取得した過去データへのアクセスを消す操作ではありません。

新しいマスターパスワードは12文字以上に加え、端末内の zxcvbn-ts（共通・英語辞書、キーボード配列、サービス名 `veylo`）でスコア3以上を要求します。新規作成と通常 / 復旧キーでの変更に適用し、既存の保管庫やバックアップの解除には適用しません。強度検査は推測容易な値を減らすための推定で、総当たり耐性を保証するものではありません。パスワードやそのハッシュを外部の照合サービスへ送信しません。

バックアップは鍵束、現行アイテム、添付のダイジェストを VMK で GCM 認証したマニフェスト付きです。個別暗号文の検証に加えて、アイテムの抜き取り・差し替えも検出します。検証完了前にローカルストアを書き換えません。古いバックアップは既存の新しいアイテムや鍵束を上書きしません。

並び順の `order` はタイトルや親IDと同じ暗号化Item本文に含め、サーバーやlocalStorageへ平文で保存しません。サイドバーの幅だけを表示設定としてlocalStorageに保持します。ページのドラッグデータは不透明なページIDのみで、タイトルや本文をDataTransferに追加しません。

ページURLは `/{workspaceId}/pages/{pageId}` で、両IDは `crypto.randomUUID()` で生成する公開可能な識別子です。IDは閲覧権限や秘密鍵として扱いません。URLにはタイトル・本文・鍵・招待トークンを含めず、ページを開くには保管庫の解除と既存のワークスペース権限が必要です。存在しないページと権限がないページは同じ案内を表示します。URLのIDはブラウザ履歴や配信サーバーから見えますが、外部サイトへは既存の `Referrer-Policy: no-referrer` により送信しません。

## 認証と鍵権限

WebAuthn の challenge は256bit乱数相当のライブラリ生成値、5分、有効な purpose とユーザー / セッションに束縛してサーバーに保持。verify の前に DELETE RETURNING で一度だけ消費します。署名、RP ID、正確な Origin、user verification、credential counter を SimpleWebAuthn で検証。counter 更新も CAS で競合を検出します。

セッションと端末 Cookie は独立した256bit乱数です。DB には SHA-256 ハッシュだけを保存。HTTPS では `__Host-`、Secure、HttpOnly、SameSite=Strict、Path=/。セッションは7日、端末認識は1年です。localhost の HTTP 開発時だけ Secure / __Host 制約を外します。重要な鍵更新 / 端末操作は5分以内の Passkey 再認証を要求し、UI は実行時に再認証します。バックアップにはマスター確認も必要です。

新しいブラウザは Passkey 認証後も pending。既存の approved 端末が承認するまで鍵束 / 同期 / 添付にアクセスできません。承認後に共有するのは KEK と復旧鍵でラップ済みの VMK で、秘密鍵の平文配布はありません。新端末のマスターパスワードで復号します。端末の HttpOnly 乱数 Cookie を持たないブラウザが公開の端末IDだけで approved にならないようにしています。

失効は全保護エンドポイントで端末状態を確認し、その端末のセッションも削除します。失効済みブラウザが Passkey で再ログインすると、別の承認待ち端末と新しい端末 Cookie を発行し、既存の失効状態は保持します。最後の承認済み端末の失効は、同時操作でも DB の更新条件で拒否し、承認する端末がなくなることを防ぎます。ログアウトは期限切れセッションや安全確認 Cookie がない状態でも実行でき、Origin・JSON・CSRF ヘッダーとレート制限を適用して、セッション・安全確認・challenge Cookie を削除します。オフライン端末の既存暗号文と既知のマスターを遠隔無効化・消去することはできません。復旧キーは Vault 復号のためのもので、失った Passkey を置き換えてサーバー認証するための機能ではありません。

全セッションの終了は、承認済み端末と直近の Passkey 再認証を要求し、そのアカウントのセッションだけを削除します。端末承認や Passkey は保持するため再ログインできます。旧版ですでに承認済み端末をすべて失効しているアカウントは、再ログインしても承認待ちになります。失効状態を自動で解除する経路は追加していません。

## XSS / CSRF / 分離

- React のエスケープと BlockNote の構造化データを使用し、機密データを `dangerouslySetInnerHTML` へ渡しません。BlockNote 内部の HTML 解析・アイコン生成が `innerHTML` を使用するため、Trusted Types の強制は未導入です。任意の文字列を許可する既定ポリシーも追加しません。
- 本番の静的シェルは生成時にインライン script の SHA-256 を `_headers` に記録し、self / hash / wasm-unsafe-eval を許可します。動的シェルはリクエスト単位の CSP nonce を使用。開発時の HMR に必要な eval 許可は localhost のみに限定。style の inline は Astryx / BlockNote に必要です。
- 外部スクリプトの許可は `https://challenges.cloudflare.com/turnstile/v0/api.js` に限定し、同ホストの別パスを許可しません。Turnstile の iframe は同ホストを許可します。許可したローダー自体は保管庫と同じページで実行されるため、Cloudflare も信頼対象です。ローダーやそのリダイレクト先が侵害された場合、CSP や非 extractable な CryptoKey では解除中の鍵の利用・平文の窃取を防げません。
- ビルドにはレビュー済みの `bun.lock` と `bun install --frozen-lockfile --ignore-scripts` を使います。固定バージョンと整合性ハッシュ、`bun audit` は既知の依存関係の確認に使い、依存パッケージ・ビルド環境・配信元の侵害に対する保証とは扱いません。これらの管理権限と配信内容のレビューも E2EE の信頼境界に含みます。
- img / media / worker は self とローカル Blob 等に限定。外部ファイル URL の自動読込みを拒否。HTML / SVG 添付の実行を禁止。
- 変更 API は正確な Origin、`X-Veylo-Request: 1`、JSON Content-Type を要求。CORS を開放しません。SameSite に加え、ヘッダー / Origin も検証します。
- ページの WebSocket は正確な Origin と HttpOnly セッション Cookie・承認済み端末を接続時に検証します。部屋は所有者とページIDで分離し、送信・配信・25秒ごとの ping でも D1 のセッションと端末状態を再検証します。接続 attachment はセッションのハッシュだけを保持します。各フレームにサイズ制限とセッション単位の rate limit を適用し、別ページの mutation を拒否します。CRDT 状態も本文と同じ E2EE の内側で、サーバーへ平文・鍵・カーソル位置を送信しません。
- HSTS（HTTPS 本番）、nosniff、no-referrer、frame-ancestors none、object-src none、base-uri none。API は no-store。API / WebSocket の予期しないエラーは固定の障害コードだけを記録し、例外の message / stack / cause、SQL と引数、Cookie / token / ID / 暗号文はログに出しません。本番の Workers observability（ログ・トレース）はデフォルト無効です。ローカル開発では有効にしています。
- 認証系20件 / 分、その他 API 300件 / 分の Cloudflare rate limit。binding がない場合は fail closed。Cloudflare の実 IP ヘッダーをキーにします。
- 全入力を Zod で検証し、Repository のクエリに所有者を含めます。R2 は所有者の名前空間に固定。Drizzle のバインドパラメータを使用します。
- 本番は事前生成した公開シェルを静的配信します。開発時 / 事前生成時の SSR も公開シェルだけ。CSP nonce を除き秘密情報を router context / hydration payload に含めません。暗号ライブラリの KDF / 復号はクライアントモジュールに限定。Server Functions で平文を扱いません。

## Notionインポート

NotionのMarkdown & CSVエクスポートは信頼しない入力としてブラウザ内で処理します。ZIPの絶対パス、親ディレクトリーへの移動、正規化後の重複パスを拒否し、再帰の深さ・エントリー数・入力サイズ・宣言された展開サイズ・実際に展開された累計サイズを制限します。Markdown / CSVの大きさ、CSVの列・セル数、取り込みページ・添付数と、既存の暗号文サイズ上限も検証します。

元のZIP・Markdown・CSVはサーバーや永続ストアへ平文で送信・保存しません。プレビューはメモリ上だけで、既存のクライアント暗号処理で全件を暗号化した後に一括保存します。エラー時は添付や同期キューを含めてロールバックします。HTMLを実行する表示は追加せず、危険なURLスキームは取り除き、外部メディアは自動取得せずリンクへ変換します。SVG / HTML添付は画像として表示せず、通常のファイルとして扱います。

元のNotionエクスポート自体は平文のファイルであり、Veylo内の暗号化はユーザーのディスク上の元ファイルを変更・暗号化しません。

## リプレイ / 巻き戻し

使い捨て WebAuthn challenge、永続 mutation ID、ID 再利用の内容比較、CAS、単調な同期カーソル、確認済み revision / バージョンの対応、鍵束 CAS とクライアントの既知バージョンで検出します。サーバーは tombstone を保持し、単に行を消しません。

初めて使う端末には信頼済みの履歴チェックポイントがありません。悪意あるサーバーが過去の暗号文を整合した過去メタデータごと提示すること、イベントを隠すこと、将来のバージョンを偽装することを完全には検証できません。外部の署名付きチェックポイント / 透明性ログ / 端末間直接照合は未実装です。独立した暗号化バックアップを保持してください。

## 検証と運用

Web Crypto / Argon2id / ラップ / master change / recovery / rotation / 改ざん / backup を Vitest + Chromium で実行。実 IndexedDB を使った同期、応答消失後の再試行、送信中の編集、競合、カーソルと revision replay を検証します。Playwright は仮想認証器を使用して端末承認 / 失効・認可・CSRF・UI と、本番 PWA のオフライン再読み込みを検証します。

`bun audit` は実行日時点の既知アドバイザリの確認で、未知の脆弱性や暗号設計の安全性の証明ではありません。Drizzle Kit の古い間接 esbuild は修正版0.28.2へ統一しています。実機 Passkey、複数ブラウザ、低メモリ端末、Cloudflare 本番設定の検証と独立レビューは公開前に別途必要です。

旧パスワード管理機能の鍵と暗号文は、既存バックアップの復旧に限って互換性を保持します。旧 Vault を削除・再解釈したり、旧アイテムをメモとして表示したりしません。マスターパスワード変更時には旧 Vault の鍵も再ラップし、既存の暗号文を復旧できる状態を保ちます。

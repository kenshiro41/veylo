# 新端末承認 v2 — OOB 設計レビュー案

> Issue #176 の実装前レビュー用。現行仕様の置換ではない。設計レビュー・実装・検証が揃うまでマージしない。

## 採用判断と信頼境界

QR と高エントロピー承認リンクを採用する。共有 PRF の保有者は両方向の MAC を生成でき、侵害 API と共謀した場合に承認済み端末の独立した証明にならない。現行 SECURITY.md の帯域外信頼起点を維持するため PRF 単独承認は不採用とする。既存 PRF による VAK ラップ・解除は変更しない。

現行 device-approval.client.ts の approvalDigest と verifiedApprovalTarget/openConfirmedDevice の双方向認証を端末内 CSPRNG 256-bit の共有秘密による OOB 認証に置換する。既存 Grant 署名・ECDH・deviceProof・再認証・復旧経路は維持する。正常なクライアント配信と秘密を守る帯域外経路が前提。改変 API/DB/DO が公開鍵・Grant・鍵束・通知を改変可能と仮定する。悪意ある JS 配信、侵害済み端末、秘密漏洩、誤承認は別の脅威である。

## 共通プロトコル

- requestId は 32-byte CSPRNG の公開 nonce と承認操作識別子を兼ねる。秘密は独立した 32-byte CSPRNG。双方とも padding なし canonical base64url 43 文字。Cookie や bearer session ID を公開要求に含めず、サーバー内部で認証済み対象セッションと紐付ける。
- 公開要求 transcript は UTF-8 の JSON.stringify による固定順序配列 `["veylo:device-approval",2,"oob",requestId,userId,targetDeviceId,targetSignPublicKey,targetEncryptPublicKey,targetFingerprint,issuedAt,expiresAt]`。時刻は安全な整数の Unix ms、expiresAt = issuedAt + 300000。既存 ID/公開鍵/fingerprint schema を利用し、fingerprint を再計算。未知の版/方式、余剰フィールド、型・長さ・canonical 表現の不一致を拒否する。
- Web Crypto HKDF-SHA-256 の IKM は秘密の raw 32 bytes、salt は requestId の raw 32 bytes、info は UTF-8 JSON.stringify の `["veylo:device-approval",2,"oob",purpose,userId,targetDeviceId,requestId]`。purpose は request または confirmation。用途別の非 extractable HMAC-SHA-256 鍵を導出。request MAC は公開要求 transcript、confirmation MAC は UTF-8 JSON.stringify の `["veylo:device-approval-confirmation",2,requestTranscriptArray,approverId,approverSignPublicKey,approverEncryptPublicKey,approverFingerprint,accessKeyVersion,normalizedGrant,normalizedKeyResponse]`。Grant/KeyResponse は既存 schema の正規化結果を使用する。Grant のキー順は id, targetDeviceId, approverDeviceId, approverKind, accessKeyVersion, ephemeralPublicKey, wrappedKey, signature, createdAt。KeyResponse は bundle, version。bundle は v, id, kdf, vaults, passkeyAccess。vault は keyVersion, master, recovery, id, kind, previous、previous の要素は keyVersion, master, recovery。passkeyAccess は v, keyVersion, recovery, credentials、credential は id, key。Envelope は v, iv, data。v2 は passkeyAccess が必須で kdf は null。optional keyVersion は未定義なら JSON に含めず、previous の既定値 [] は含める。配列順は保持する。固定ベクトルは packages/crypto/src/device-approval.test.ts に置き、request/confirmation の期待 MAC を独立した HMAC/HKDF 計算で得た。MAC は 32-byte canonical base64url、subtle.verify で検証する。
- 承認側は要求 MAC と対象鍵・pin を検証し、明示承認と Passkey 再認証後に同一セッション/ストア/lock generation、鍵世代、対象鍵、要求・期限を再検証する。既存署名付き Grant と確認 MAC を作成する。対象鍵の OOB 検証・明示承認・再認証後に対象 pin を既存 deviceTrust の pendingPins に永続化してから確定 API を呼ぶ（既に確定済みの pin は保持する）。pin 保存失敗なら確定しない。保存後にセッション・sealed VAK・失効を再確認する。確定応答後に pin を原子的に確定済み pins へ移す。API 応答喪失・確定後のローカル保存失敗では pendingPins を保持し、同じ認証済み鍵による再承認で復帰する。未確定 pin は配布先資格と区別し、未解決の間は鍵ローテーションを停止する。サーバー一覧の pending/rejected/欠落だけでは除外しない。明示的な再認証済み拒否は未確定 pin をローカルで失効として記録し、鍵共有済みの可能性があるためローテーションを要求する。既に確定済みの pin は拒否では除外せず明示的な失効を要求する。サーバー応答のみで pin を再構築しない。新端末はローカルの現行要求との一致、確認 MAC、pin、Grant 署名・復号、鍵束と世代を検証するまで解除・同期しない。既存 PRF/VAK 一致確認も維持する。
- API は要求を所有アカウント・対象端末・認証済み対象セッション・deviceProof に束縛する。承認者の現行セッション/再認証、対象状態・鍵、現行 requestId/期限、bundleVersion/accessKeyVersion を Drizzle D1 の条件付きバッチで検証し、端末承認・Grant・確認 MAC/承認者公開鍵を同一トランザクションで確定する。MAC の真正性はクライアントが判断する。claim は対象端末と現行 requestId に限定し、既存認証と証明を維持する。拒否・失効・ローテーション・再発行・Grant 差替えで旧確認を無効化する。

## 状態遷移と障害復帰

- 既存 deviceApproval メタデータを未照合マーカーとして拡張し、秘密を除く現行要求情報を永続化する。秘密はメモリだけ。マーカーを要求登録より先に保存し、pending/approved にかかわらずマーカーが存在する間は解除・同期を拒否する。サーバーの approved や DO 通知だけでは消さない。
- pending または approved だが未照合の対象端末は、認証済み対象セッションと deviceProof によって要求を新規発行/再発行できる。approved の再承認は既存 renewApproval を利用する。照合済み端末に未照合状態を強制しない。正常 API では現行要求を CAS で置換し、旧確認を無効化する。Grant の再承認による置換は現行要求 ID・旧 Grant ID（存在する場合）・鍵世代を条件とし、状態と同一バッチで確定する。再発行だけを理由に既存の有効 Grant を無条件削除しない。
- 承認応答消失時、秘密と期限が有効なら現行 requestId の確定済み結果を再取得する。承認済みでも秘密が消失した場合、期限超過、キャンセル、ローカル要求不一致の場合は新しい requestId/秘密で再発行・明示再承認する。永続マーカーは継続する。古い結果を新要求に適用しない。
- 同一要求の確定は一回、同一確定結果の読取は再試行可能。ローカルで現行マーカーと要求が一致することを既存 IndexedDB トランザクション内で確認し、pin・鍵束保存・マーカー消費を原子的に行う。失敗時はマーカーを保持して同期しない。成功後に既存自己 Grant 保存と同期へ進む。
- 有効期限は5分。生成側は monotonic 経過時間と期限を確認し、受領側も認証された発行/期限とローカル時刻を確認、取得後の monotonic 経過時間で残存期限を延長しない。時計不整合・再起動で鮮度確認不能なら再発行。API の期限チェックだけを信頼しない。ロック・ログアウト・アカウント切替・所有権喪失で秘密を破棄する。秘密/一時バイトをログ・API・DO・永続ストアに送らず、使用済みバイトを finally でゼロ化する。
- v1 手動照合への切替は明示操作で新要求を作る。v2 未照合要求のまま v1 確認や PRF 解除で通過させない。復旧キーによる既存の独立復旧は維持する。

## 実装境界と共通検証

Stack 1 は OOB 共通基盤と QR。device-trust、device-approval、vault-devices、vault-account-approval、shared schema、API devices、D1 repository、既存承認 UI/Story を必要な範囲で変更する。Stack 2 は同一ペイロードのリンク受領と共有 UI のみ。承認・同期処理を複製しない。

正常2端末、別 credential/アカウント、PRF 非対応、MAC・鍵・Grant・鍵束・世代・版・方式改変、期限、再利用、対象セッション変更、同時承認、再発行 CAS、拒否/失効、通知欠落、D1確定直後の応答消失/リロード/期限切れ、approved 未照合からの再承認、ローカル保存失敗、旧方式/復旧の回帰を検証する。UT/DB/API/E2E と実機 (#18) を区別する。設計レビュー通過前に実装しない。

## QR 方式（Stack 1/2）

PRF を利用できない端末でも独立した帯域外トラストアンカーを維持する。新端末が認証済みの未照合対象セッションで CSPRNG 256-bit のペアリング秘密を生成する。共通プロトコルの公開 requestId とは別値とする。ペアリング秘密は共有者のみに渡し、サーバーには公開要求と request MAC のみを登録する。QR は公開要求を識別する情報と秘密を運ぶ。一方向で公開鍵だけを読む設計、6 桁コード、サーバーが生成・保存する秘密は採用しない。

### 片方向の伝達と双方向の認証

1. 新端末は `oob` 方式の要求を登録し、QR を表示する。QR の形式は固定 origin の /device-approval#v2.<requestId>.<secret> とし、Stack 2 のリンクと同一の parser を利用する。公開要求のアカウント ID、対象端末 ID、公開 nonce、要求 ID、期限を参照して完全な要求と照合する。秘密と識別情報の形式は長さ上限と canonical base64url を厳格に検証する。QR の内容を任意 URL として開かない。
2. 承認端末で利用者が明示的にカメラを起動し、QR を読み取る。現在のアカウント・対象端末を確認し、共有秘密から導出した request HMAC 鍵で公開要求を認証する。サーバーが返した ECDSA/ECDH 公開鍵からフィンガープリントを再計算し既存 pin と照合する。秘密なしでは API/DB が要求を書き換えられない。相手の画面を利用者が直接確認することが QR の帯域外前提である。
3. 承認端末の利用者が対象を確認し承認ボタンを押し、Passkey 再認証する。既存 ECDH Grant と確認 MAC を同一 D1 バッチで確定する。QR のカメラ入力だけで自動承認しない。
4. 新端末は同じ秘密から導出した confirmation HMAC 鍵で確認 MAC を検証し、双方の端末鍵・要求・Grant・鍵束・世代を認証する。Grant 署名検証・復号・ローカル原子的消費まで共通処理を用いる。DO 通知や状態の approved のみを信頼しない。利用者による QR の再読み取りや長い確認情報の逆方向コピーは不要。

QR とリンクは同じ `oob` 暗号方式として transcript に束縛する。QR/link はその同じペイロードの搬送手段であり、暗号方式の切替ではない。oob と v1 の混同は拒否する。秘密を知る第三者は MAC を作れるため、撮影/画面共有/盗み見のない経路が前提。秘密漏洩時に侵害 API と共謀した第三者に対する相互認証を保証しない。正常 API の認可、端末秘密鍵、再認証、署名検証は残るが、それだけで漏洩を無害化できるとは扱わない。

### UI と依存関係

既存承認モーダル内に QR 表示/スキャンを追加し、共通の承認状態・対象検証・確定操作を再利用する。スキャンはユーザー操作後の getUserMedia に限り、HTTPS/権限拒否/カメラなし/読み取り不能に対応。既存 UI の操作所有権を取得開始時に捕捉し、閉じる・キャンセル・アカウント切替・ロック・unmount で失効させる。既存ストリームを停止し、権限プロンプト中に所有権が失われた場合は遅れて解決した MediaStream の全 track を即停止する。decoder の遅延結果も破棄する。別の状態機械は作らない。現行 server.ts と pwa.ts の Permissions-Policy は camera=() なので、スキャンを実際に有効化する変更では SSR と静的 PWA の双方を camera=(self) に揃え、利用者操作以外でカメラを起動しないことを検証する。QR 生成/読取ライブラリ選定は実装時に既存依存、最小バンドル、CSP、ライセンス、最低リリース日、Bun audit を確認する。ネイティブ BarcodeDetector の全環境利用可能性は仮定しない。外部 QR 生成サービスに秘密を送らない。カメラ拒否/非対応/読取不能は同一有効 OOB 要求・秘密のまま Stack 2 のリンクに搬送手段だけ切り替える。キャンセル・期限切れ・漏洩疑いでは旧要求を無効化し、新要求と秘密を発行する。

### 検証

共通検証に加え、QR 往復の canonical 形式、誤った secret・アカウント/端末・期限切れ、別要求への転用、差し替え、QR からの任意 URL/巨大入力拒否、カメラ拒否/解除/停止、キャンセル、再読み取り、異なる PRF の 2 端末、応答消失と同時承認を確認する。権限プロンプト中の閉じる/ロック/切替後の遅延 stream と decoder、QR/link 両方からの同一要求の重複確定拒否も確認する。仮想認証器/モックカメラでの E2E と実機のカメラ互換性は別記録とする。

## 高エントロピー承認リンク（Stack 2/2）

QR と同一の oob ペアリング秘密・request/confirmation MAC を使う。新端末で 32-byte CSPRNG 秘密を生成し、利用者が選択した信頼できる帯域外経路で承認端末へ共有する。リンクは固定アプリ origin と固定 path の fragment を用いる。形式: `/device-approval#v2.<requestId>.<secret>`。secret は canonical base64url の 43 文字、requestId は公開の非 bearer 識別子とし、QR と同一の厳格な parser を共有する。query/path への秘密埋め込み、外部短縮 URL、HTTP での秘密送信は行わない。

### リンク受領境界

既存 use-app-link.ts は useLayoutEffect と popstate/hashchange で workspace invitation と端末承認の fragment を処理するが、__root.tsx の BrowserRuntimeOwner/Scripts の初期化より先に除去する保証がない。既存 app-link parser と受領処理を共有できる最小の早期境界を優先する。初回ナビゲーションではルーター・監視・第三者コードの実行前に fragment を取得して history.replaceState で除去し、起動済み SPA/PWA への受領はルーターの location 購読より前に処理することを必須とする。これを保証できない場合は既存アプリと分離された最小の受領 entry を用い、既存 UI に秘密を URL/永続化/別ブラウザ転送なしで渡せることを実証する。既存 PWA Service Worker はナビゲーション失敗時に / のキャッシュへフォールバックしていた。新 worker は /device-approval をネットワーク専用にして汎用キャッシュへのフォールバックを拒否する。旧 worker が制御中の場合は旧シェルへのフォールバックが残り得るため、更新境界・初回起動側の保護を別途実証する。起動境界は SSR・キャッシュ済みシェル・既存 SPA/PWA を含めて検証する。device-approval-link.client.ts に URL を消去してから payload を返す受領プリミティブを置く。blocked の場合は起動を停止する。TanStack Start の custom client entry は URL 除去を同期実行し、成功後だけ React/Start の bootstrap を dynamic import する。popstate/hashchange の capture listener を router 初期化前に登録し、blocked 時は hydration を行わず、既に起動済みなら React root を unmount する。秘密はモジュール内の単一 inbox から既存 useAppLink に一度移譲し、閉じる/ロック/アカウント切替/期限で破棄する。専用アプリを追加しない。無効形式や例外でも fragment を監視・ルーターに渡さず除去し、replaceState 失敗時は秘密を破棄してアプリ初期化/承認を停止し、秘密を含まない固定 URL に置換遷移する。監視/第三者スクリプトに露出しないこと、Referrer-Policy: no-referrer、適切な CSP とキャッシュ制御を必須とする。fragment は HTTP に含まれないが、ブラウザ履歴や同期、拡張機能、共有アプリのクリップボード/プレビュー/ログが絶対に秘密を取得しないとは保証できない。PWA/モバイルで通常ブラウザが開く場合も承認済み端末のローカル鍵・ストアを確認し、別ブラウザに秘密や端末鍵を自動転送しない。

秘密は短命なメモリに限定し、URL の除去に失敗した場合、再読み込み、ログアウト、ロック、別アカウントへの切替、期限超過、キャンセルで破棄する。対象アカウントで承認済みかつ解除済みの端末でのみ共有秘密の要求 MAC を検証し、対象端末を表示して明示承認・Passkey 再認証する。リンクを開く操作や GET、リンクプレビューによって承認状態を変更しない。承認結果は共通の署名付き Grant と confirmation MAC で新端末が検証するため、逆方向の長文貼り付けは不要。

### 残余リスク・フォールバック

リンク共有経路が秘密・真正性を保つことが必要。受領者や共有サービスが秘密を流出させた場合、侵害 API と秘密保有者の共謀に対する MAC による認証保証は失われる。256-bit は推測耐性であって漏洩耐性ではない。正規 API の認可・deviceProof・再認証・Grant 署名・ローカル pin/失効確認は維持するが、秘密漏洩時の独立した相互認証を保証するとは説明しない。コピーや共有はユーザー操作時のみ、UI に信頼できる経路で共有する旨を明示し、不審時は旧要求を廃棄・再発行する。短い数値コードへのフォールバックは設けない。利用可能な承認済み端末がない場合は既存の Passkey + 256-bit 復旧キー経路へ案内し、リンクを復旧権限として扱わない。

### 検証とリリース境界

QR/link の同一ペイロード互換性、初回・起動済みSPA/PWAでルーター/監視より前のfragment除去、無効形式・例外・replaceState失敗時のfail closed、URL/HTTP/Referer/ログ/分析/例外への秘密露出がないこと、リンクプレビューによる副作用なし、誤った origin/path/secret、形式違反、異なるアカウント/セッション/端末、期限、再利用、キャンセル、リンク漏洩時の前提、PWA とブラウザのストア分離、旧方式/復旧経路を確認する。実装では docs/AUTHENTICATION.md・SECURITY.md・README・Story を現行契約に合わせて更新し、このレビュー用提案は重複仕様にせず整理する。

全スタックの設計レビュー、実装、検証が完了するまで Draft を維持する。レビューは 1→2、統合は依存先に 2→1 の順に行い最後に main へ反映する。部分実装で旧方式を削除しない。

### リンク受領のリリース境界

承認リンクは別ドキュメントへのブラウザナビゲーションで開く。アプリ内ルーターへ秘密付きURLを渡さない。通常ブラウザとService Worker制御中の画面からのリンク遷移、履歴戻る・進むを実ブラウザで検証する。新SWは承認パスをキャッシュフォールバック対象外とする。旧SWのオンライン時はネットワーク優先で新シェルを取得するが、オフラインで旧シェルを返す状況では旧コードの起動前除去を後から保証できない。旧世代の配布済み環境を含む移行・リリース境界の実証を行うまでリンク方式をリリースしない。合成旧世代のテストは実際の配布済み旧世代を代替しない。

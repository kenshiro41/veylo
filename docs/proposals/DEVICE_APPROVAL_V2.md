# 新端末承認 v2 — 設計レビュー案 (PRF / 共通基盤)

> Issue #176 の実装前レビュー用。現行仕様の置換ではない。採用判断と実装・検証が揃うまでマージしない。

## 信頼境界

現行 `device-approval.client.ts` の approvalDigest は、帯域外の確認情報を通じて要求、承認者の公開鍵、署名済み Grant、鍵束を結び付ける。`vault-devices.client.ts` の verifiedApprovalTarget と `vault-account-approval.client.ts` の openConfirmedDevice はこの検証を省略できない。新方式はこの二方向の認証を別の信頼起点で置換し、既存 Grant 署名・ECDH・deviceProof・再認証・復旧経路は維持する。正常なクライアント配信が前提。改変 API/DB/DO が公開鍵・Grant・鍵束・通知を書き換えられると仮定する。悪意ある JS 配信、侵害済み端末、利用者の誤承認は別の脅威である。

## 共通プロトコル（レビュー案）

- v2 の公開要求は固定順序 JSON 配列を使う。用途・版・方式・アカウント ID・対象端末 ID・対象 ECDSA/ECDH 公開鍵と再計算可能なフィンガープリント・公開 CSPRNG nonce (32 bytes)・非 bearer の承認セッション識別子・発行/期限・PRF の場合 credential ID を含む。旧 v1 の nonce を新方式の共有秘密として再利用しない。
- セッションごとの認証鍵を Web Crypto HKDF-SHA-256 で導出し、HMAC-SHA-256 の request / confirmation に別々の info を使用する。salt は公開 nonce、info は用途・版・方式・アカウント/端末 ID・セッション識別子を固定順序で束縛する。要求 MAC は公開要求全体、確認 MAC は公開要求全体・承認者 ID と双方の公開鍵・フィンガープリント・署名済み Grant 全体・鍵束と bundleVersion/accessKeyVersion 全体を束縛する。既存 Valibot schema で正規化し、HMAC は subtle.verify で検証する。未知の版/方式、余剰フィールド、不正なサイズ・時刻を拒否する。
- 承認側は要求 MAC と対象鍵・ローカル pin を検証してから明示承認と Passkey 再認証を行う。再認証後に同一セッション/ストア/lock generation、現在の鍵世代、対象鍵、要求・期限を再検証して現行署名付き Grant を作成し、確認 MAC を生成する。新端末はローカルの現行要求に一致する確認 MAC、承認者 pin、Grant 署名と復号、鍵束、世代を検証するまで解除/同期しない。
- API は要求を所有アカウント・pending 対象セッション・deviceProof に束縛し、承認者の現行認証済みセッションと対象状態・鍵・要求 ID/期限・bundleVersion/accessKeyVersion を Drizzle D1 の条件付きバッチで確認する。既存 `approveDevice` の状態変更と Grant 保存に同一要求の確認 MAC/承認者公開鍵の保存を加え、単回の確定にする。秘密を送らず、サーバーは MAC の真正性を判断しない。既存 claim の認証/証明を維持し、取得は対象端末と要求 ID に限定する。ローテーション・失効・拒否・再発行・Grant の差し替えで旧確認を無効化する。
- 5 分を上限とし、サーバー時刻だけに依存せずクライアントが生成した期限とローカル経過時間を双方が確認する。時計不整合・再起動等で鮮度を確認できない場合は再発行。ローカル要求・認証鍵の消費と pin/鍵束の保存は既存 IndexedDB トランザクションへ統合する。通知は再取得の契機のみ。競合時は失敗を安全に扱い、別方式への自動ダウングレードをしない。
- 秘密・PRF 生値は API、DO、ログ、分析、永続ストアへ送らない/保存しない。PRF 生値・一時バイトは finally でゼロ化。再取得できない秘密や失われたアクティブ要求は再発行し、古い v1 は独立した明示的なフォールバックとして保持する。

## PRF 方式

現行 `readPasskeyKey` は PRF 生値を `derivePasskeyKey` に使った直後に消去し、`PasskeyKey` は AES 用鍵のみを保持する。その AES 鍵の流用やエクスポートではなく、同一 WebAuthn PRF 入力 `veylo:vault-unlock:1` の実際の 32-byte 出力から、別 info で上記承認専用 HMAC 鍵を導出する。用途別非 extractable CryptoKey の短命な所有を検討し、raw PRF を保持しない。既存 PasskeyKey の汎用化や秘密のサーバー転送は不要。

対象端末の実際の credential と PRF 出力で要求 MAC を生成し、承認端末はその credential が信頼済みローカル鍵束にあることを確認する。ユーザーの明示操作で同じ credential の PRF を取得し、その既存 VAK ラップを復号して現在の sealed VAK と一致する場合にだけ要求 MAC を受理する。承認側の再認証を兼ねる場合も server WebAuthn verification と deviceProof を省略しない。対象側も受領後に当該 credential の PRF ラップを復号し、Grant の VAK と一致することを必須とする（現行 verifyApprovalPrf の失敗許容は v2 PRF 方式では不可）。取得できない場合や異なる credential は明示的な QR/リンク/従来方式へ切り替え、新しい要求を作る。

### 信頼起点の変更（要採用判断）

PRF を共有信頼起点にすると、同じ PRF を取得できる主体は両方向の MAC を生成できる。独立した帯域外確認と同等とは言えない。パスキー提供者のアカウント侵害等で同一 credential/PRF を取得した攻撃者に対して、独立した端末鍵照合による保護は弱まる。承認済み端末の明示操作・再認証を正規クライアントと正常 API で必須にしても、悪意ある API と PRF 保有者の共謀に対する承認者の独立した証明にはならない。これを許容できる場合に限り PRF 方式を採用する。端末承認の独立性を同じ脅威モデルで要求するなら PRF 単独方式は不採用とし、QR/リンク等を使う。VAK ラップの世代・credential 失効と PRF 保有者の残存能力も別評価する。

## 実装境界・検証

共通基盤と PRF を最初の実装 PR の責務とする。対象: passkeys.client / device-trust / device-approval / vault-devices / vault-account-approval、shared schemas、API devices、D1 repository、既存承認 UI/Story。QR・リンクは次の PR に分離し、共通の確定・解除処理を利用する。既存の v1 と 2 要素復旧は変更しない。

必須検証: 同一 credential 成功、異なる credential/同名 credential/PRF 非対応・未取得、別アカウント、PRF ラップと VAK 不一致、MAC・公開鍵・Grant・鍵束・版/方式改ざん、期限・再利用・対象セッション変更、同時承認・更新競合、応答消失・通知欠落、拒否/失効、旧方式/復旧の回帰。UT/DB/API/E2E と実機互換性 (#18) を区別する。PRF 対応と同期 PRF の一致は実機で確認するまで断定しない。

設計レビューで特に確認する項目: PRF 信頼起点の採否、端末/セッション所有と失効・競合の原子性、正規化された transcript、時刻の扱い、保管庫/アカウント切替時の一時鍵破棄。設計レビュー結果が確定するまで実装・有効化しない。

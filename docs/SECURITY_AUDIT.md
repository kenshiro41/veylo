# Veylo Security Audit

監査日: 2026-11-17。対象: `7d246c31f77b30fdfec3c99fc0539c7df2a85b6b` / v0.1.57。
所有者の許可に基づくローカルでの防御的監査。プロダクションコード・互換性形式・依存関係は変更しない。
監査開始時に存在した `CODE_AUDIT.md`、`CODE_AUDIT_FINAL_REVIEW.md`、`ADVERSARIAL_REVIEW.md` は背景として参照し、今回の判定は現行実装と再実行結果から行う。統合時のmain `8419597` は監査文書3件の削除のみで、監査対象のプロダクションコードに差はない。

## 実行管理

このファイルは調査単位ごとに更新する。調査済みは安全性の保証ではなく、下記の対象と方法で確認したことを示す。

| 単位                                     | コード調査 | 仕様照合                             | ローカル検証                              | 記録状態     |
| ---------------------------------------- | ---------- | ------------------------------------ | ----------------------------------------- | ------------ |
| アーキテクチャ・信頼境界                 | 済         | 対象外                               | 既存テスト再実行済                        | 下記に記録済 |
| Passkey・challenge・セッション・端末承認 | 済         | WebAuthn Level 3・実ライブラリ確認済 | SA-01/03再現済                            | 下記に記録済 |
| E2EE・KDF・鍵寿命・ローテーション        | 済         | RFC 9106・NIST SP 800-38D確認済      | 既存テスト再実行済                        | 下記に記録済 |
| CRDT・オフライン同期・永続化             | 済         | Yjsの利用経路を確認                  | SA-02をAPI/D1とChromiumで再現済           | 下記に記録済 |
| Durable Objects・WebSocket・分離         | 済         | Cloudflare制約を照合済               | 実workerd/D1/R2で19件成功                 | 下記に記録済 |
| XSS・CSP・バックアップ・依存関係         | 済         | CSP・配信元の信頼を確認              | 既存テスト・依存監査・本番モードPWA検証済 | 下記に記録済 |
| 最終検証・優先順位                       | 済         | 対象外                               | 下記の全チェック成功                      | 記録済       |

調査範囲を超える未検証項目、追加調査の優先順位、実行環境の制約は [SECURITY_AUDIT_FOLLOWUP.md](SECURITY_AUDIT_FOLLOWUP.md) に引き継ぐ。プロダクション修正はこの監査に含めず、バージョンは0.1.57を維持する。

## 判定概要

以下は初回監査時点の判定。追加調査後の最新判定は末尾の「追加調査 / 2026-11-17」に記載する。

確認済み: **High 1件、Medium 1件、Low 1件。Criticalは未確認**。
別にリソース上限についてMedium相当の疑い1件を残す。重大度は影響と成立条件、検証状況は証拠の強さを表す。アカウントを持たない第三者によるVault復号、他アカウントへの認証バイパス、GCMの偽造成功は確認していない。

| ID    | 重大度         | 検証状況  | 概要                                                                   | 優先順位     |
| ----- | -------------- | --------- | ---------------------------------------------------------------------- | ------------ |
| SA-01 | High           | Confirmed | 失効前に認可された処理が失効後に承認状態・データを更新できる           | 1            |
| SA-02 | Medium         | Confirmed | GCM認証失敗のイベントが共有履歴の後続取得と通常の修復を妨げる          | 2            |
| SA-03 | Low            | Confirmed | WebAuthnのuserHandleをcredential所有者と照合していない                 | 3            |
| SA-04 | Medium（暫定） | Suspected | 履歴・添付・接続総量の予算がなく、継続的な資源消費を抑制できない可能性 | 計測後に決定 |

## アーキテクチャと保護対象

| 境界               | 入力・出力・状態                                                                     | 信頼するもの／検証                                                                                           |
| ------------------ | ------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------ |
| 解除中のブラウザ   | パスワード→Argon2id KEK→VMK→リビジョンごとのItem Key→本文。復旧鍵は別経路でVMKを解除 | Web Crypto、hash-wasm、同一オリジンJS、ブラウザ・OS。非extractable鍵も同一オリジンJSからの利用を防げない     |
| IndexedDB          | 暗号文、outbox、履歴、競合、添付、ラップ済み鍵、既知のversion/cursor                 | 永続状態は外部入力。復号とID/鍵世代/CRDT検証が必要。ローカルチェックポイント自体の完全な差替えは検知不能     |
| HTTP→Hono Worker   | Passkey応答、Cookie、暗号化mutation、添付、共有アクセス                              | Origin/JSON/CSRFヘッダー、Turnstile、session/device、所有者・membership、Zodを順に確認                       |
| Worker→PageRoom DO | ハッシュ済みsession ID、user/page/workspace ID、clearance期限、暗号化イベント        | 公開HTTPの任意の内部ヘッダーをそのまま信用せず、Workerが検証済み値を再設定。DOでもD1と部屋IDを確認           |
| DO→D1              | HTTPと共通のpush処理、CAS、履歴・イベント                                            | D1を永続的な正とし、DOのメモリに未確定編集を置かない。SQLite triggerの失敗では書込みも巻き戻る               |
| Worker→R2          | 所有者で名前空間を分離した暗号化添付                                                 | membership/所有者、現行世代、D1登録、R2条件付き書込み。R2だけにある未登録オブジェクトはAPI公開しない         |
| サーバー→ブラウザ  | 鍵束、履歴、競合、WSイベント、添付                                                   | GCM、文書ID・削除状態、既知revision/version、ACK内容、単調cursorを確認。サーバーの署名付き完全履歴証明はない |

クライアントは `apps/web/src/application/vault.client.ts`、暗号は `packages/crypto/src/index.ts`、HTTPは `apps/api/src/index.ts`、DOは `apps/api/src/page-room.ts`、永続化は `packages/db` / `packages/storage`、同期は `packages/sync` を追跡した。UIの呼出し元、PWA、バックアップ、Notion取込み、マイグレーション、運用設定と関連テストも確認した。

保護対象は、本文・タイトル・タグ・親子関係・ファイル名・添付平文・秘密鍵、書込み権限、既存の未同期編集と履歴。サーバーには不透明ID、所有者・参加資格、時刻、サイズ、削除フラグ、アクセス頻度、Passkey公開鍵、ラップ済み鍵が見える。これらのメタデータを秘匿する設計ではない。

脅威モデルは次のとおり。

- 未認証の第三者、別アカウント、承認待ち端末、失効済み端末からのAPI/WS入力。
- 共有鍵と編集権限を持つ悪意ある参加者。不正データを作れるが、別の個人Vaultの鍵は持たない。
- 通信断、再送、逆順、クラッシュ、同時実行、ストレージ障害。
- D1/R2/バックアップの読取り漏洩、および応答を改変・欠落させるサーバー。後者の可用性・鮮度を完全に保証する仕組みはない。
- XSS、依存・ビルド・配信JSの侵害はE2EEの外側の信頼境界として評価する。侵害されたブラウザ/OSや同一オリジンJSから秘密を隠せるとは判断しない。

## SA-01 / High / Confirmed — 失効と副作用の間に認可が失効する競合

**対象:** [認証middleware](../apps/api/src/index.ts#L199)、[recent](../apps/api/src/index.ts#L85)、[端末操作](../apps/api/src/index.ts#L441)、[changeDevice](../packages/db/src/accounts.ts#L200)、[pushのSQL条件](../packages/db/src/index.ts#L66)。WSにも [メッセージ認可](../apps/api/src/page-room.ts#L160) とpushの間があるが、今回の競合再現はHTTPについて実施した。

**根本原因:** middlewareが取得したsessionとapproved状態をContextに保持し、後続のD1更新が呼出し元session/deviceの現在の状態を条件に含めない。`changeDevice` は対象端末の所有者・状態と最後の承認済み端末の保護を検査するが、操作する側のsessionを受け取らない。ItemのSQLは所有者・membership・鍵世代を検査するが、session失効は検査しない。認可後のawaitをまたいで権限が失われても副作用を確定できる。

**成立条件・影響:** 攻撃者が失効前の有効な承認済みsessionで処理を開始し、失効と確定を競合させる。端末承認には開始時点で5分以内の再認証も必要。同一アカウントに承認待ちの攻撃者端末がある場合、元端末の失効完了後に別端末へ信頼を残せる。新しい端末のログインにはPasskey、復号にはマスター等が引き続き必要であり、それらを無条件に迂回する問題ではない。失効後に開始した新規リクエストは401になる。

**ローカル再現:** `scripts/security-audit.test.ts` のSA-01の2テストを実行する。

1. 所有者・2台のapproved端末・1台のpending端末を隔離D1へ作る。承認APIを呼び、永続化呼出しの直前をスケジューラで停止する。
2. 呼出し元端末を別の操作で失効し、session行が削除されたことを確認して再開する。スケジューラは本来のRepositoryへ委譲し、認可クエリは置換しない。
3. **期待:** pendingは承認されない。**実際:** HTTP 200、pending→approved。対照として、失効後に新しく同じAPIを呼ぶと401。
4. 同期APIでは実Requestの本文読取りを認可後に停止し、その間に端末を失効する。**期待:** itemsとsync_eventsに追加なし。**実際:** Itemとイベント1件を確定。実PageRoomの通知認可は失効を検知するため最終HTTP応答は503だが、書込みは取り消されていない。

テストは実D1、実Repository、実Hono、実PageRoomの認可を使用。DOへのbinding transportと同時実行の待合せだけをローカル化し、外部環境を攻撃していない。実ネットワーク上での競合成功率・WSでの同じ競合は未計測。

**推奨修正:** 変更を確定するD1文に、actor sessionの存在・期限・user/device対応・approved状態を含める。端末/鍵の管理操作では必要な再認証期限も確定時に評価する。HTTPとWSを同じ条件へ接続する。単なる直前の再SELECTだけでは再び競合するため、更新条件または同等の原子性が必要。失効、全session終了、session期限切れと競合する回帰テストを拒否動作へ変更する。

## SA-02 / Medium / Confirmed — 認証失敗の暗号文が共有履歴を停止させる

**対象:** [サーバーpush](../apps/api/src/page-room.ts#L24)、[D1履歴保存](../packages/db/src/index.ts#L46)、[認証・隔離境界](../apps/web/src/application/vault.client.ts#L516)、[受信イベント処理](../packages/sync/src/index.ts#L179)、[隔離の保存](../packages/storage/src/index.ts#L80)。

**根本原因:** サーバーはE2EE本文のGCM認証を行えず、形式が正しければ認可済み参加者の暗号文を履歴へ保存する。クライアントはGCM認証失敗をthrowし、隔離処理に到達しない。現在の隔離はGCM認証に成功した後のJSON/CRDT不正を対象とする。HTTP pullは過去イベントを順に適用するため、失敗したイベントを毎回再読込みし、その後の正しいイベントへ進めない。

**成立条件・影響:** approved端末とmembershipを持つ参加者が、GCM tag/AADの対応が壊れた暗号文を1件送る。共有鍵を持つ正規の編集者でも故意・バグで起こせる。対象ワークスペースの履歴をこの位置から読む端末が同期できなくなる。すでに問題のcursorを通過した端末や別アカウント全体への影響は実証していない。個人Vaultや保存済みの正常な暗号文は保たれ、偽造平文が受理される問題ではない。

**ローカル再現・結果:**

- `scripts/security-audit.test.ts` のSA-02: 実membershipを用意し、正しい暗号文のrevisionIdだけを変更してGCM認証を壊す。実API/D1はHTTP 200で保存。正しい修復暗号文も次版として200で保存するが、pullには不正イベントと修復の両方が残る。前者の実復号は失敗し、後者の実復号は成功する。
- `tests/vault.test.ts` のSA-02: 実AES-GCM・Yjs・IndexedDB・`syncNow`で、正常イベント→不正イベント→別ページの正常イベントを取得する。**期待:** 正常データを保持し、異常を明示した上で他ページと信頼できる修復を取り込める。**実際:** `syncNow` が失敗、後続ページは未保存、取得cursorは未確定、不正イベントは隔離されない。正しい修復を履歴末尾に追加して再試行しても同じ位置で停止する。

ブラウザテストで置換するのはHTTP応答のみ。実API/D1の受理は別のテストで確認している。アプリ全体のデータ削除や復号鍵の漏洩は確認していない。

**推奨修正:** GCMに失敗したイベントにも、正常ページ・outboxを保持する隔離と、他ページの取得を継続できる復旧経路を設計する。不正イベントのversion/cursorを信頼済みとして扱ってはならない。既存の `quarantine` はversionやbaseVersionも進めるため、例外を一律falseへ変えるだけでは不十分。受信位置と信頼済み状態を分け、欠落をUIへ残し、認証できた後続スナップショットによる明示的復旧を検証する。署名を導入しても悪意ある鍵保持者による不正本文の隔離は別途必要。

## SA-03 / Low / Confirmed — WebAuthn userHandleの対応確認がない

**対象:** [登録時のuserID](../apps/api/src/index.ts#L244)、[discoverable認証options](../apps/api/src/index.ts#L301)、[認証](../apps/api/src/index.ts#L317)。依存側は `@simplewebauthn/server@14.1.0` の `esm/authentication/verifyAuthenticationResponse.js` を確認した。

**根本原因:** アプリは `response.id` でcredentialを選び、署名等を検証するが、`response.response.userHandle` を登録時のUTF-8アカウントIDと比較しない。ライブラリはuserHandleの型を確認するだけで、アプリのアカウントとの対応までは判断しない。[WebAuthn §7.2 step 6](https://www.w3.org/TR/webauthn-3/#sctn-verifying-assertion) の対応検証が不足する。これはライブラリの署名検証を破った結果ではなく、アプリ側の利用契約の不足。

**成立条件・影響:** 有効なcredential署名を用意できるクライアントが、別アカウントのuserHandleを返す。不整合な応答が受理されるが、ログイン先は署名されたcredentialの所有者から決定される。今回のテストでは別アカウントのsessionは得られず、アカウント乗っ取り・UV迂回は実証していない。そのためLowとする。

**再現・結果:** `scripts/security-audit.test.ts` のSA-03で、実P-256鍵・COSE公開鍵・ECDSA署名、正しいchallenge/RP ID/Origin/UP/UVを使い、userHandleだけを別のfixtureアカウントにする。**期待:** 不整合として拒否。**実際:** HTTP 200、元credential所有者のapproved sessionが発行される。WebAuthn検証関数はモックしていない。

**推奨修正:** discoverable loginではuserHandleの存在と正規base64urlを検証し、復号したbytesが登録済みアカウントのuserIDと一致することを確認する。再認証でもcredential・session・userHandleの同一アカウント対応を検証する。userHandle単独で認証先を切り替えてはならない。不在・不一致・別ユーザー・正常値をテストする。

## SA-04 / Medium（暫定） / Suspected — 総量制限と回収方針の不足

**対象:** [履歴trigger](../packages/db/migrations/0001_atomic_events.sql#L1)、[D1 push/pull](../packages/db/src/index.ts#L46)、[ローカル履歴](../packages/storage/src/index.ts#L65)、[添付保存](../apps/api/src/index.ts#L630)、[WS接続](../apps/api/src/page-room.ts#L106)、[本番rate limit](../apps/web/wrangler.prod.jsonc#L33)。

入力単位の上限はあるが、アカウント/ワークスペース全体の履歴bytes、添付累計、同時接続数のアプリ側予算とcompaction/GCは見当たらない。1更新で現行Item・revision・sync_eventへスナップショットが保存される。WSはIPベースの接続時制限とsessionベースのフレーム制限であり、同一ユーザーの別sessionをまとめる上限ではない。[Cloudflareのrate limit](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/) は拠点単位・近似的で、総保存量を制限しない。

**成立条件・影響の疑い:** 正規権限を持つ利用者の継続更新・大量添付・多数接続により、費用増加、D1/ブラウザ容量到達、部屋単位の可用性低下が起き得る。コードの未実装部分は確認したが、実サービスのプラン・課金上限・WAFを含めた枯渇や、特定の負荷値での障害は再現していない。過去の `ADVERSARIAL_REVIEW.md` にも履歴増大・孤立R2が残存リスクとして記録されている。

**推奨検証・修正:** 個人利用/少人数共有の想定規模、保存予算、接続予算を決め、隔離環境で継続更新・復帰時間・bytes・接続数を計測する。必要な上限をサーバーで原子的に適用する。履歴GCはオフライン端末の未送信編集・tombstone・復旧可能なcheckpointを仕様化した後に行い、単純な古い行の削除はしない。

## 調査済みチェックリストと問題未確認の範囲

| 済  | 対象                          | 実装・検証で確認したこと                                                                                                                         | 残存リスク・限界                                                                                                      |
| --- | ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------- |
| [x] | challenge生成・目的・失効     | SimpleWebAuthn生成値、256bit cookie token、5分、purpose/user/session、DELETE RETURNINGで一度だけ消費。実workerdで再送を拒否                      | 期限切れ認証データは毎時掃除。大規模発行はrate limitと運用に依存                                                      |
| [x] | 登録・認証の暗号検証          | 実依存ソースのtype/challenge/exact Origin/rpIdHash/署名/UP/UV/counterを確認。アプリはUV必須。仮想Passkeyのブラウザ検証を実施                     | userHandleはSA-03。実機の生体認証、synced Passkey、各OSの挙動は未検証                                                 |
| [x] | session・cookie               | CSPRNG 32bytes、D1はSHA-256、7日。HTTPSでHost/Secure/HttpOnly/Strict/Path=/、ログイン時に旧sessionを削除。recentは5分                            | middleware以降の失効競合はSA-01。スライディング更新はない                                                             |
| [x] | pending・端末承認・再ログイン | pendingはme/logout以外を拒否、完全な端末ID照合、承認はpendingから一度だけ。失効後のPasskeyログインは新pending。最後のapprovedをSQL条件で保護     | cookieと端末の対応はサーバーへの信頼。全approved端末を喪失した場合の回復は未実装                                      |
| [x] | CSRF・他ユーザー分離          | exact Origin、JSON、X-Veylo-Request、Cookie。所有者/membership、room名、R2名前空間を確認。実D1/R2/WSで別アカウントの分離を再確認                 | 正しいOrigin値だけで認証されるわけではない。GETの権限・ブラウザ同一オリジン制約は別途必要                             |
| [x] | KDF・パスワード               | Argon2id m=65536KiB/t=3/p=1、salt16bytes、出力32bytes。固定paramsとsalt長、12文字/zxcvbn score3を確認                                            | RFC 9106の第2推奨はp=4。p=1との差はブラウザ向け選択であり「RFCの推奨値と完全一致」とは扱わない。総当たり速度は未計測  |
| [x] | AES-GCM・nonce・AAD           | 鍵256bit、tag128bit、毎回CSPRNGのIV12bytes。本文とラップで用途/ID/revision/世代/時刻/削除を結合。改ざんと別文脈を実テストで拒否                  | ランダムIVは数学的な一意性保証ではない。鍵単位の呼出し数を数える仕組みはなく、長期大量利用時はNISTのbudget評価が必要  |
| [x] | 鍵分離・寿命                  | KEK/VMK/Item Key/復旧鍵/共有鍵/招待tokenとsecretを分離。Item Keyはrevisionごとに生成。非extractable、raw一時配列の消去とロック世代をテスト       | JS文字列・GC領域の確実なゼロ化は保証不能。同一オリジンJSは鍵を利用できる                                              |
| [x] | 公開鍵・新端末の鍵配布        | Passkey公開鍵は認証用。端末間ECDHや公開鍵でのVMK再ラップは実装しない。サーバーにはKEK/復旧鍵で包んだVMKだけを渡す                                | 認証公開鍵の置換はサーバー認証を破るが、それだけでVMKは復号できない。マスター/復旧鍵のオフライン推測は可能            |
| [x] | マスター変更・VMK更新         | 新salt/KEKで現行/旧VMKを再ラップ。鍵束CASと投影triggerは原子的。VMK更新後の未送信編集を現行世代へ再暗号化                                        | 過去VMKを保持するため過去データのアクセス回収はない。端末失効だけではVMKを更新しない                                  |
| [x] | 共有停止・鍵更新              | 新共有鍵、所有者用ラップ、世代CAS、member/invitation削除を同一D1 batchで実行。旧世代書込みと復帰端末をテスト                                     | 取得済みの平文・旧鍵・暗号文は回収不能。現行ページ全件の即時再暗号化とは異なる。新招待には過去鍵も含まれる            |
| [x] | CRDT検証                      | AEAD後にitem ID/本文/削除、Yjs snapshot/base/形式、未解決依存、merge後サイズを確認。不正な認証済みCRDTを隔離し、正常ページとoutboxを保持         | AEAD失敗はSA-02。Yjs内部のclientIDは著者の認証ではない。パーサーのCPU/メモリ耐性を網羅的fuzzingしたわけではない       |
| [x] | 重複・逆順・CAS・ACK          | 永続mutation ID、内容一致、version CAS、trigger原子性、ACK全暗号文比較、送信中の編集保持、Web Locksをテスト                                      | 署名付き著者証明はない。共有鍵保持者同士の更新は暗号学的に区別できない                                                |
| [x] | rollback・欠落                | 既知revision/version、bundle同版差替え、単調cursor、保存済み最大headを検査。HTTP/WSの受信位置とpull済みcursorを分離                              | 新端末、DB消去、途中の未見イベントの隠蔽、整合した未来version/cursor偽装は完全検知不能。外部checkpoint/透明性ログなし |
| [x] | オフライン復帰・保存障害      | items/queue/revisionsのIndexedDB transaction、保存列、失敗時outbox保持。D1失敗・応答消失・再送・同時編集・鍵世代変更をテスト                     | 未保存450msの編集やOS強制終了の完全復旧は保証不能。IndexedDBそのものの消去/evictionにも独立バックアップが必要         |
| [x] | 削除・復元・compaction        | 認証されたtombstone、オフライン編集で削除解除しない、親循環の決定的投影、復元時に既存内容を上書きしない                                          | compaction/履歴GCは未実装。容量はSA-04。旧鍵束と異なるバックアップは空プロファイルへの復元が必要                      |
| [x] | DO接続・IDOR                  | userId:pageIdまたはworkspaceId:pageId、DO ID一致、session/user/approved/membership、exact WS Originを確認                                        | 内部bindingが信頼境界。任意公開DO URLはない。接続総数のアプリ上限はSA-04                                              |
| [x] | WSメッセージ・再接続          | フレーム1.1MB、session rate limit、同ページ/世代、送信/配信/pingでD1再検査。clearance期限、再接続後の差分取得を実workerdで確認                   | pingはクライアントの25秒timerであり、サーバー側の失効pushではない。アイドル失効socketが即時消える保証ではない         |
| [x] | DOメモリと永続状態            | D1を先に確定→ACK→broadcast。同mutationの再送、D1 trigger失敗、hibernation復帰で確認                                                              | 通知失敗でも保存済みの場合があるため再送は同IDが必要。DO eviction/リージョン障害の本番試験は未実施                    |
| [x] | XSS・表示・添付               | React escape、BlockNoteの構造化データ、危険URLを空にする既存ブラウザテスト。添付はmagic bytesによる限定画像/それ以外octet-stream。Blob URLを破棄 | Trusted Types強制は未導入。未知のBlockNote/ブラウザ欠陥や全ファイル形式を保証しない                                   |
| [x] | CSP・配信・SW                 | 公開シェルだけSSR、nonce/hash CSP、外部scriptはTurnstileの特定パス、API no-store、SWのAPI除外、PWA cacheは公開assetだけ                          | 許可したTurnstile loaderは解除画面と同権限。配信/依存/loader侵害で鍵・平文を窃取可能。E2EE単独では防げない            |
| [x] | バックアップ・取込み          | VMK認証manifestで抜取り/差替えを検知、全復号とCRDT検証後に原子的restoreMissing。ZIP traversal/重複/展開量/深さ、危険URLを検査                    | 書出し上限64MiB、無制限のブラウザメモリを前提にしない。元のNotion exportは平文のまま                                  |
| [x] | ログ・依存・運用設定          | HTTP/WSは固定failure codeのみ、本番observability無効。固定lockfile/ignore-scripts。既知アドバイザリ照合は検出0                                   | Cloudflare管理権限、実WAF/backup/secret設定、ソースマップの公開可否は本番未確認。依存の未知欠陥は残る                 |

依存側のAES/Web Crypto・hash-wasm・SimpleWebAuthn・Yjsの実装自体を形式検証/暗号解析した監査ではない。アプリの呼出し方、固定版の必要な内部処理、実行時の結果を照合した。発見なしの行も、テストが対象としていない攻撃に対する保証ではない。

## 最終検証結果

| コマンド                                                                    | 結果                                                                                                                                     |
| --------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `bun install --frozen-lockfile --ignore-scripts`                            | 成功。lockfile変更なし                                                                                                                   |
| `bun run lint` / `bun run lint:types` / `bun run typecheck`                 | すべて成功。型チェック102ファイル。抑制・除外・閾値変更なし                                                                              |
| `bun run test:coverage`                                                     | 26ファイル・647件成功。statements 89.11%、branches 85.86%、functions 85.41%、lines 90.24%。全体・個別の既存閾値を通過                    |
| `bun run test:cloudflare`                                                   | ローカル待受ポート権限付き再実行で19件成功。実workerd・D1・R2・WebSocketを含む                                                           |
| `bun test --preload ./scripts/bun-compat.ts scripts/security-audit.test.ts` | 追加の監査再現4件成功。SA-01が2件、SA-02/03が各1件                                                                                       |
| `bun run test tests/vault.test.ts -t SA-02`                                 | 追加のChromium/IndexedDB再現1件成功。全体647件にも含む                                                                                   |
| `bun run test:deploy`                                                       | 25件成功。デプロイ手順のローカルfixtureテストであり、実デプロイはしていない                                                              |
| `bun run test:e2e` / `bun run test:e2e --last-failed`                       | 合計37シナリオ成功。初回33成功・4失敗・PWA専用2件skip。既存マイグレーション3件をローカルD1へ適用した後、失敗4件はすべて成功              |
| `bun run build`                                                             | client・Worker・公開シェルを生成                                                                                                         |
| `VEYLO_PWA_TEST=1 bun scripts/run.ts e2e tests/e2e/pwa.spec.ts`             | 作成済みビルドで2件成功。CSP・API境界・オフライン再読込み・編集・取込みを確認。本番モードのローカルpreviewであり本番環境への接続ではない |
| `bun audit --json`                                                          | ネットワーク権限付き再実行で終了0・`{}`。照会時の既知アドバイザリは検出なし。未知の問題を保証しない                                      |

監査再現テスト5件の「成功」は、現在の欠陥を再現できたことを意味し、安全性の合格を意味しない。修正時には期待結果を拒否・復旧動作へ変更する。既存プロダクションコードは変更していないため、変異テスト全96件の再実行は今回行っていない。

実行環境の制約: 初回のworkerdテストは `listen EPERM`、依存監査は `DNSResolveFailed`。権限付き再実行で解消した。E2Eの初回失敗はローカルD1に既存マイグレーションが未適用の状態で発生し、適用後は再現しない。追加テスト作成中の本文待合せ不備・型/Lint違反はハーネスを修正して再検証し、脆弱性の証拠には数えていない。GitのHTTPS認証が利用できずfetchは失敗したため、GitHub接続のGit Data APIを反映経路として使用する。本番環境へのリクエストや負荷試験は実施していない。

## 修正優先順位

1. **SA-01:** 失効を確定時の認可条件へ含める。信頼を別端末に残せる可能性があるため最優先。
2. **SA-02:** 不正暗号文による停止の隔離・回復を設計する。信頼済み状態を偽装されたversionで進めないことと、既存データ保持を同時に検証する。
3. **SA-03:** WebAuthnのアカウントとuserHandleの対応を実装する。現状の署名・Origin・UV検証は維持する。
4. **SA-04:** 想定規模と予算を定めて測定し、必要な上限・GC/checkpointを設計する。負荷測定前に枯渇を確認済みとしない。

## 仕様参照

- [WebAuthn Level 3 §7.2](https://www.w3.org/TR/webauthn-3/#sctn-verifying-assertion): 登録済みcredential、challenge、RP ID、Origin、UP/UV、署名、userHandle。
- [RFC 9106 §4・§7.4](https://www.rfc-editor.org/rfc/rfc9106.html#section-4): Argon2idのパラメータ。Veyloの64MiB/t=3/p=1はRFCの64MiB/t=3/p=4と完全には同じではない。
- [NIST SP 800-38D](https://csrc.nist.gov/pubs/sp/800/38/d/final): GCM、AAD、IV一意性と鍵当たりの呼出し制約。
- [Cloudflare Rate Limiting](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/): レート制限は拠点単位・近似的であり、厳密なグローバル上限ではない。

## 追加調査 / 2026-11-17 — FOLLOWUPの照合と再現

[SECURITY_AUDIT_FOLLOWUP.md](SECURITY_AUDIT_FOLLOWUP.md) の11項目と添付キャッシュの追加疑義を、`f6d855cb0081710c7502a09ad5f561ce7a3b65f2` / v0.1.57で調査した。前回対象からプロダクションコードに差はない。今回も修正・形式変更・依存更新は行わず、監査記録と再現テストだけを追加した。修正リリースではないためバージョンは維持する。上の検証件数は初回監査の記録として残し、以下を追加調査時点の結果とする。

**追加後の判定: ConfirmedはHigh 1件、Medium 2件、Low 1件。SA-04はMedium相当のSuspectedを維持。** SA-01の影響経路とSA-03の入力条件を拡張確認し、添付キャッシュの疑義を **SA-05 / Medium / Confirmed** とした。Critical、別アカウントへの認証バイパス、GCM偽造成功は今回も確認していない。テスト成功には欠陥の再現成功を含み、修正完了や安全性の合格を意味しない。

### SA-01の追加再現 — 鍵更新・添付登録・共有作成

**証拠:** [追加D1/R2テスト](../scripts/security-audit.test.ts#L227)。実HonoとRepository、隔離したworkerdのD1/R2を使用し、Requestの本文読取りだけを認証middleware通過後に停止する。停止中に別操作で端末を失効、全sessionを削除、または当該sessionの`expires_at`を過去に変更し、`accounts.session`が取得不能であることを確認して再開した。全session削除は実Repositoryを直接呼び、期限切れは実時間待機ではなくDB状態で制御した。

**期待:** 確定前に呼出し元の権限を失った操作は拒否され、D1/R2に新しい副作用を残さない。

| 対象                   | 失効 / 全session終了 / 期限切れの実際の結果                        |
| ---------------------- | ------------------------------------------------------------------ |
| `POST /api/keys`       | 3条件とも200。既存鍵束を入力した更新で`bundleVersion`が1→2になった |
| `PUT /api/files/:id`   | 3条件とも200。D1の添付登録とR2オブジェクトが残った                 |
| `POST /api/workspaces` | 3条件とも201。個人Vaultとは別に共有Vaultが作成された               |

各条件で、失効後に新規開始した同じ要求は401。初回監査2件と合わせ、SA-01が同期・端末承認だけの問題ではないことを確認した。鍵更新はCAS、添付は所有者・membership・鍵世代のSQL条件を持つが、actor sessionの有効性を確定条件へ含めていない。共有作成のD1 batchも同様である。

**未検証:** native workerdでの認可後/確定前のWS競合、実ネットワークの遅延本文、共有停止・招待・参加・改名それぞれの競合、実時間のsession/recent期限超過。既存のnative WSテストは失効後のメッセージ拒否を確認するが、進行中の競合の証拠にはしない。修正時は全変更APIとWSの確定条件を調べ、単なる直前の再SELECTで済ませない。

### SA-02の追加再現 — HTTP pullのページ境界

**証拠:** [Chromium/IndexedDBテスト](../tests/vault.test.ts#L1840)。正常→GCM不正→別ページの正常という同じ履歴を、単一pullと1イベントずつの複数pullで比較した。実AES-GCM・共有鍵・`syncNow`を使用し、HTTP応答だけを置換した。

**期待:** 正常データと未送信編集を保ち、異常を表示した上で他ページと認証できる修復を取得できる。**実際:** どちらも不正イベントで停止し、後続ページは保存されない。単一pullでは取得cursorが未確定、分割pullでは先行する正常イベントのcursor=1だけが確定する。末尾へ正常な修復を追加しても同じ位置で失敗する。成功済みのページが境界前にあっても、SA-02は回復しない。

今回の分割はページ境界のロジック確認であり、サーバーの実100件/1,000,000bytes境界を再現したものではない。WS受信、旧鍵/新鍵、初回共有端末、未送信編集を持つ端末との全組合せ、および復旧実装の検証は残る。

**復旧仕様で必要な条件:** 受信したが認証していないイベントの記録を、信頼済みrevision/version/headと分離する。他ページを継続取得しても、失敗イベントのversionをoutboxのbaseVersionへコピーしない。同じページの認証済み後続スナップショットから復旧する場合は、ページ/Vault/鍵世代/CRDTの対応と既知履歴の後退を検証し、欠落表示を残す。現行`quarantine`はversion・baseVersion・headを進めるため、GCM例外を一律falseに変更するだけではこの条件を満たさない。これは修正の受入条件であり、実装済みの保証ではない。

### SA-03の追加検証 — モックなしのWebAuthn異常系

**証拠:** [実署名の対照9件](../scripts/security-audit.test.ts#L461)。各ケースに独立したP-256鍵、credential、challengeを用意し、アプリの`/auth/login/verify`と実SimpleWebAuthnを通した。HTTPのOriginは正常に保ち、署名対象の値だけを一条件ずつ変更した。

| 入力条件                                                   | 期待                         | 実際                                                                            |
| ---------------------------------------------------------- | ---------------------------- | ------------------------------------------------------------------------------- |
| 正常な署名・Origin・rpIdHash・challenge・UP/UV・userHandle | 受理                         | 200、credential所有者のapproved session                                         |
| 誤Origin / 誤rpIdHash / 誤challenge / UVなし / UPなし      | それぞれ拒否                 | 5条件とも400 `PASSKEY_INVALID`、session Cookieなし、counter更新なし             |
| 正常入力の署名だけを1bit変更                               | 拒否                         | 400、session Cookieなし、counter更新なし。検証結果falseのためエラー本文は空文字 |
| userHandleを省略し、他は正常                               | discoverable loginとして拒否 | **200、credential所有者のapproved session**。SA-03の追加成立条件                |
| 保存counter=0、正常署名の応答counter=0                     | 受理                         | 200。counterを増やさない認証器のAPI側対照                                       |

初回の別アカウントuserHandleの再現も成功した。[WebAuthn §7.2 step 6](https://www.w3.org/TR/webauthn-3/#sctn-verifying-assertion)では事前にユーザーを特定しない場合にuserHandleの存在とcredential所有者の対応確認を要求する。今回の正常対照は、他の入力不備によって異常系の拒否が隠れないためのもの。登録・再認証の同等な実署名異常系、iOS/Safari、Android/Chrome、Windows Hello、外部キー、synced Passkeyは未検証で、実機項目を完了扱いにはしない。

### SA-05 / Medium / Confirmed — 未認証添付のキャッシュが再取得とバックアップを妨げる

**対象:** [認証前のキャッシュ保存](../apps/web/src/application/vault.client.ts#L1513)、[その後の復号](../apps/web/src/application/vault.client.ts#L1501)、[全キャッシュ添付を検証するバックアップ](../apps/web/src/application/backup.client.ts#L28)。FOLLOWUP末尾のNeeds Reviewを、[再現2条件](../tests/vault.test.ts#L2290)によりConfirmedへ更新する。

**根本原因:** `loadAttachment`はスキーマと要求IDだけを確認し、GCM認証や鍵/Vaultの対応検査より前に`uploaded: 1`で永続化する。失敗後はキャッシュが優先され、再取得・隔離・復旧操作がない。`writeBackup`は参照の有無を問わずキャッシュされた全添付を復号するため、未認証キャッシュ1件でも書出しが失敗する。

**成立条件:** 解除中の端末に、要求IDが一致する形式上有効な不正添付を初回ダウンロードさせる。改変されたサーバー応答・保存データ破損、または不正添付を用意できる共有編集者が入口となり得る。今回はクライアント側のHTTP応答を置換して実証した。通常の添付APIは既存オブジェクトの不一致な上書きを拒否するため、第三者が任意の既存添付をAPIで差し替えられることを意味しない。

**入力・期待・実際:**

1. 正常な添付を実AES-GCMで生成し、contentだけを認証不能なbytesへ変更する。別条件では同一添付ID・未知のVault IDの暗号化添付を返す。未送信ページと別の正常なローカル添付も保存する。
2. **期待:** 不正添付は使用可能なキャッシュへ入らず、正常応答に戻った後は安全に再取得できる。既存のページ・outbox・正常添付・バックアップの回復経路を保持する。
3. **実際:** 2条件とも表示は拒否するが、不正添付がIndexedDBに残る。応答を正常化して再試行し、さらにロック/再解除しても失敗し、HTTP取得は初回の1回だけ。Blob URLは作られない。バックアップ書出しも失敗する。
4. 未送信queueは不変で、別の正常添付は表示可能。不正な遠隔キャッシュの1行だけをテスト内で取り除くと正常応答を取得し、表示とバックアップが成功した。これは原因を切り分ける対照であり、利用者向けの復旧機能ではない。

**影響と限界:** 添付閲覧に加え、当該ローカルストアのバックアップ作成を継続して妨げるためMedium。平文漏洩・GCM偽造・既存正常データの削除は確認していない。別Vault条件は鍵を持たないVaultの応答であり、別Vaultの平文を表示できたという結果ではない。ダウンロード中にロックした既存テストにも保存内容の検査を追加し、暗号文が残っても平文URLを返さないことを再確認した。

**修正の受入条件:** 復号・対応検査・ロック世代確認が成功するまで使用可能なキャッシュへ入れない。既存の不正遠隔キャッシュには、正常データと未送信添付を失わない隔離・再取得の操作を設ける。未知の鍵世代を一律破損として削除せず、鍵更新後の再試行と区別する。バックアップが不正添付を黙って省略して成功したように見せない。SA-02と同様に、認証失敗と認証済みだが不正な内容を分けて扱う。

### FOLLOWUPの全項目の到達点と残件

表の「部分検証」は完了を意味しない。実機・本番・長期負荷・災害試験について、ローカルテストを代用しない。

| 項目 / 優先                           | 今回の状態・証拠                                                                                                                                                                                         | 残る検証・判断                                                                                                                                                      |
| ------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 失効競合 / P1                         | **追加9条件でSA-01を再確認。** 鍵更新・添付登録・共有作成を上記の3種類の権限喪失と競合させた                                                                                                             | native WSの認可後競合、残る共有管理API、実期限、修正後の副作用なしの検証                                                                                            |
| 不正暗号文の回復 / P1                 | **部分検証。** 単一/複数pullで停止を再現し、信頼済み状態と受信位置の分離を受入条件として整理                                                                                                             | 実100件/bytes境界、WS、鍵世代、初回端末、outboxとの組合せと復旧実装                                                                                                 |
| 保存・接続予算 / P1                   | **SA-04はSuspectedのまま。** `pageSize`の100件/1,000,000bytes制限、履歴trigger、添付登録、`getWebSockets`によるfan-outを再読。毎時清掃はchallenge/session/招待の期限切れだけで、本文履歴・R2のGCではない | 想定利用者数・期間・保存/接続予算の決定。隔離D1/R2でbytes・CPU/メモリ・接続数・復帰時間・費用を測定。枯渇閾値は未計測                                               |
| WebAuthn実機・異常系 / P1             | **APIの実署名異常系を部分完了。** 正常2条件、拒否6条件、userHandle省略の欠陥1条件                                                                                                                        | 登録/再認証の異常系と各実機。APIでcounter0を受理してもsynced Passkeyの実機確認にはならない                                                                          |
| Cloudflare本番設定・バックアップ / P1 | **コードのみ確認。** 本番テンプレートはHTTPS Origin/RP ID、`workers_dev: false`、custom domain、observability/traces無効。`upload_source_maps: true`はアップロード設定であり公開URLの有無を証明しない    | 本番に未接続。運用者による実route・secret・WAF・権限・ログ・公開asset/ソースマップ・D1/R2保持/復元のread-only確認と、隔離コピーでの復元演習                         |
| Yjs/BlockNote fuzzing / P2            | **既存の決定的テストを再実行。** 不正snapshot、未解決依存、形式・サイズ・mergeの拒否を確認。`identify`の子ブロック再帰とYjs/BlockNote処理に独立したCPU/メモリ実行上限は見当たらない                      | 隔離worker/browserに外側から期限・メモリ上限を設けた生成試験は未実施。深いchildren/型衝突/小入力増幅、失敗前後のqueue/cursorをseed付きで確認                        |
| nonce予算・独立暗号レビュー / P2      | **コード・仕様の照合。** 下記の鍵用途と条件付き計算を追加。衝突・暗号破りは未確認                                                                                                                        | 全端末の実seal回数・鍵寿命、実機KDF時間・攻撃コスト、独立専門家のレビューは未実施                                                                                   |
| 悪意あるサーバーの鮮度・完全性 / P2   | **仕様・コードの限界を再確認。** GCMのAADはrevision等を結合するが、サーバー採番のversion/cursorや履歴全体の完全性を認証しない。`assertHistoryHead`は保存済みheadとの比較だけ                             | 未見イベント隠蔽・初回履歴・DB消去の追加モデル試験は未実施。外部checkpoint/端末間照合を必要とするか製品判断。新しい脆弱性件数には加算しない                         |
| 強制終了・eviction・災害復旧 / P2     | **制御された失敗試験まで。** IndexedDB transaction・outbox保持・D1 trigger rollback・WS復帰と、下記E2Eの空プロファイル復元を確認                                                                         | OS/ブラウザ強制終了、quota/eviction、DO eviction/リージョン障害、D1/R2を揃えた実災害復旧は未実施。450msの未保存編集やDB全消去を保護する保証はない                   |
| 配信JS・Turnstile供給経路 / P2        | **リポジトリ内の経路のみ確認。** CSPは特定loaderを許可。deployは本番設定からビルドし、secretを一時ファイルのmode0600で渡しfinallyで削除。固定依存の既知アドバイザリは下記の照会時点で検出なし            | 実CI/CD権限・監査ログ・依存更新承認・侵害検知/停止手順と外部loaderの配信内容は未検証。許可された悪意あるJSから非extractable鍵で平文を守る保証はない                 |
| Passkey/承認端末の全喪失 / P2         | **復号と認証復旧を分離。** バックアップは空プロファイルへ復元可能。`assertCompatible`は別鍵束への直接復元を拒否し、`connect`はbundle/accountの一致を要求。既存bundle IDの再登録は`ACCOUNT_EXISTS`        | 復旧鍵でサーバー認証やpending承認を代替するフローはない。新アカウントへの直接バックアップ取込みを可能とは判断しない。移行の製品要件と実利用者手順の設計・検証が必要 |
| 添付キャッシュ / 追加疑義             | **SA-05 / Medium / Confirmed。** 認証失敗・未知Vault・ロック中完了を実Chromium/IndexedDBで確認                                                                                                           | 安全なキャッシュ確定、既存不正キャッシュの隔離・再取得、バックアップの明示的な回復手順                                                                              |

### nonce・保存量・災害復旧の評価条件

`seal`は毎回12bytesのCSPRNG IVを使う。[NIST SP 800-38D §8.3](https://nvlpubs.nist.gov/nistpubs/Legacy/SP/nistspecialpublication800-38d.pdf)の乱数IVに対する鍵当たりの呼出し上限は、同じ鍵の全端末・全用途を合算して`2^32`。用途別AADはnonceの衝突予算を分離しない。VMK/共有鍵にはItem Keyのラップ、添付鍵のラップ、ワークスペース名、所有者用共有鍵ラップ、バックアップmanifest等の該当する用途を合算する。KEK/復旧鍵はVMK世代のラップを数え、更新ごとの新しいItem Key/添付鍵による本文暗号化とは区別する。

独立一様な96bit IVを仮定した衝突確率の上界`q(q-1)/2^97`をBunで計算し、`q=1,000,000`で約`6.31e-18`、`q=2^32`で約`1.16e-10`を得た。これは利用回数を仮定した計算であり、実際の利用量の測定・CSPRNGの検証・NIST適合性の認証ではない。端末横断のカウンターも上限強制も現行実装にはなく、運用上の寿命を確定できない。Argon2idの実装は64MiB/t=3/p=1を維持し、[RFC 9106 §4](https://www.rfc-editor.org/rfc/rfc9106.html#section-4)の64MiB/t=3/p=4との差を解消したとは扱わない。

履歴triggerは現行itemに加えrevisionとsync_eventへ暗号化スナップショットを保存する。大きさSのスナップショットをN回更新すれば、これらの暗号文だけで概ね`(2N+1)S`となる（同程度のサイズを仮定し、索引・行メタデータ・ローカル複製を除く）。これはSQLからの容量見積りで、負荷測定や課金額の実測ではない。[Cloudflareのrate limit](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/)を総保存量・同時接続数の予算へ読み替えない。

[D1 Time Travel](https://developers.cloudflare.com/d1/reference/time-travel/)はD1の復元機能であり、R2添付・ブラウザの未同期outbox・Passkey/端末承認をまとめて回復する手順の証明にはならない。保持期間や利用可否は実環境で確認し、D1登録と対応するR2オブジェクト、鍵束、バックアップを揃えた復元と復号を隔離環境で検証する必要がある。本番の復元・負荷試験は実施していない。

### 追加調査の検証記録

| コマンド                                                                    | 今回の結果                                                                                                                         |
| --------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `bun install --frozen-lockfile --ignore-scripts`                            | 成功、lockfile変更なし。Bun 1.4.4                                                                                                  |
| `bun run lint` / `bun run lint:types` / `bun run typecheck`                 | 成功、102ファイル。閾値・抑制・除外の変更なし                                                                                      |
| `bun test --preload ./scripts/bun-compat.ts scripts/security-audit.test.ts` | **22件成功**。初回4件、SA-01の追加9条件、WebAuthnの対照9条件                                                                       |
| `bun run test tests/vault.test.ts -t 'SA-0[25]\|downloaded attachment'`     | **5件成功**。SA-02の2条件、SA-05の2条件、ロック中の添付完了1件                                                                     |
| `bun run test:coverage`                                                     | **26ファイル・650件成功**。statements 89.11%、branches 85.86%、functions 85.41%、lines 90.24%。既存閾値を維持                      |
| `bun run test:cloudflare`                                                   | **19件成功**。実workerd/D1/R2/native WSの既存回帰。認可後のnative WS競合を追加実証したものではない                                 |
| `bun run test:deploy`                                                       | **25件成功**。ローカルfixtureのみで実デプロイではない                                                                              |
| `bun run db:migrate` / `bun run test:e2e`                                   | 既存3マイグレーションをローカルだけへ適用。**37件成功・PWA専用2件skip**。空プロファイルへのバックアップ復元を含む                  |
| `bun run test:pwa`                                                          | 権限付き再実行で本番モードのclient/Worker/公開シェルをビルドし、**2件成功**。ローカルpreviewのCSP・API境界・オフライン再読込を確認 |
| `bun audit --json`                                                          | ネットワーク権限付きの再実行で終了0・`{}`。照会時の既知アドバイザリ検出なし                                                        |

ローカル待受は初回`listen EPERM`、依存監査は初回`DNSResolveFailed`となり、権限付き再実行で解消した。初回ビルドはesbuildの`The service was stopped`で終了し、権限付きの`test:pwa`ではビルドを含め成功したが、停止原因は特定していない。追加テスト作成時には、個人Vaultも含む共有一覧の期待件数、署名検証falseのエラー本文、テスト関数の複雑度に不備があり、テストを修正して再実行した。これらは新しいアプリ欠陥に数えない。プロダクションコードは変更していないため変異テスト全件の再実行は省略した。Git HTTPS認証は利用できず、成果物のmain反映には接続済みGitHubのGit Data APIを使用する。

**修正順序:** SA-01を最優先とし、SA-02の同期回復とSA-05の添付/バックアップ回復、SA-03のuserHandle対応確認を続ける。SA-04の予算決定・計測と本番設定/実機検証は並行して残す。今回の追記によりFOLLOWUP全項目が完全検証・修正済みになったとは扱わない。

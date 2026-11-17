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

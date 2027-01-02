# 個人履歴・添付の暗号処理と配布コスト

[Issue #274](https://github.com/kenshiro41/veylo/issues/274) と [PR #560](https://github.com/kenshiro41/veylo/pull/560)。2027-01-01、Linux x64、Bun 1.5.0、Chromium 159.0.8154.6、Miniflare 5.20261217.1。比較元・比較先とも `bf6add012e4a3de099244d8d9136792bffa9385c`。同一コードで通常構成と検証構成の差を測った。合成データ、ローカルのみ。

## 実測

| 指標                                          |          通常 |     pq-review |
| --------------------------------------------- | ------------: | ------------: |
| 端末署名公開鍵 / 配布公開鍵（base64url 文字） |     122 / 122 |   2646 / 1579 |
| Grant 署名（base64url 文字）                  |            86 |          4498 |
| 個人 Grant JSON（bytes）                      |           596 |          6341 |
| 承認 QR URL（https://example.com、bytes）     |           126 |           126 |
| 測定用 JS / gzip（bytes、同じ取込範囲）       | 93605 / 32570 | 93597 / 32568 |
| 100 履歴の再暗号化（ms、中央値）              |          28.7 |          28.9 |
| 1 MiB 添付の復号と再暗号化（ms、中央値）      |          46.7 |          47.6 |
| workerd 署名検証 1 要求（ms、平均経過時間）   |          3.85 |          4.84 |
| workerd プロセス CPU（ms/要求、概算）         |          1.67 |          4.33 |
| workerd RSS（MiB、開始 → 終了）               |  99.1 → 109.6 | 102.7 → 116.0 |

一時的な計測コードを `bun --preload ./scripts/bun-compat.ts` で実行した。次の条件で再現する。

1. Bun.build で browser 向けに minify し、import.meta.env に DEV=true と MODE=development または pq-review を設定する。端末配布、履歴・添付処理、承認 URL 生成を単一の測定モジュールに含める。ローカルの Playwright route で HTTPS 応答を返し、端末鍵 2 組を生成、ランダムな 32 bytes の VAK を配布して復号一致を確認する。
2. 独立な AES-256-GCM 鍵 2 本を用意する。4,096 文字の同一 ASCII 文字列と連番のオブジェクト 100 個を個別に暗号化しておき、reencryptRevision を直列に実行する。添付はゼロ埋めの 1 MiB を同じ ID のまま世代 1 から 2 に変更する。1 回ウォームアップ、5 回測定。計測外で最終レコードの連番と復号した添付の長さを確認した。DB、通信、競合解決は含まない。
3. 同一モジュールを Miniflare の ESM Worker（互換日 2026-12-01）に渡す。Chromium の Grant と公開鍵を JSON で渡し、verifyDeviceGrantSignature の成功を確認する。1 回ウォームアップ後に同じ入力を dispatchFetch で 30 回直列送信する。Linux の /proc から子 workerd の利用者・システム CPU 合計差（100 ticks/s）と RSS（4096 bytes/page）を採取した。ホストの経過時間は応答本文の取得を含む。

## 判定の限界

暗号処理の往復と署名検証が成功し、QR の長さは増えていない。測定用 JS は両構成で同じモジュール群を含み、本番アプリの配信サイズ差を表さない。プロセスの CPU と RSS は課金 CPU、isolate のヒープ上限、ピークメモリとは異なる。

Bun で署名検証に成功した端末移行返信 1 件は 9,264 bytes。64 台分の Grant と 63 件の返信だけで推定 989,456 bytes。API 上限 1,100,000 bytes に対し、鍵束・所有する共有先・復旧署名等に使える残りは最大 110,544 bytes。実データによる最大要求の成功を保証しない。D1 の最大行・バッチ、レート制限下の移行総時間、全ロールの共有再配布、本番ビルドと実際の Worker の余裕は未確認。本番有効化の根拠にはしない。

回帰検証は `bun run test --mode pq-review apps/api/src/integration/api-pq-migration.test.ts apps/web/src/application/sync/pq-notes.test.ts`。複数端末 E2E はテスト側も検証構成のスキーマで動くよう `DEV=true MODE=pq-review bun --bun node_modules/@playwright/test/cli.js test --project=e2e tests/e2e/veylo-multi-device.spec.ts --workers=1` を使用する。

## 2027-01-02 アプリ全体のビルド比較

[PR #567](https://github.com/kenshiro41/veylo/pull/567) の `8acdef396ded160d92751e0c7aca5767dc62c64e` で同一ソースを比較。ローカルの開発用 binding を使い、通常の最適化ビルドと、計測専用 Vite 設定で暗号方式だけを変更したビルドを各 1 回実行した。

| 対象                           |      通常 | 耐量子方式の試算 |
| ------------------------------ | --------: | ---------------: |
| Web JS 合計（bytes）           | 6,638,212 |        6,659,801 |
| Web JS 個別 gzip 合計（bytes） | 2,125,051 |        2,131,118 |
| Worker 転送量（KiB）           |  2,219.20 |         2,232.66 |
| Worker gzip（KiB）             |    472.04 |           474.81 |

計測時のみ Vite の先行 transform で `packages/shared/src/device-auth.ts` の `PQ_REVIEW` 宣言を定数 true に置換した。残りの DEV 条件や登録ゲートは変更していない。各ビルドで `apps/web/.cloudflare/output/v1/workers/default/assets` 以下の JS と MJS 全 62 ファイルを集計し、Python gzip レベル 9 で個別に圧縮した。Worker は `bun run cf deploy --dry-run --prebuilt` の Total Upload を記録した。検証用ビルドのクライアントと Worker 双方に耐量子 suite 文字列が含まれ、通常版では含まれないことを確認した。計測後は通常版を再ビルドした。初回読込量、実環境の CPU とメモリ、本番公開後の移行時間はこの測定から判断できない。

鍵更新の送信前には鍵束・Grant・返信・共有先を含む JSON 全体を UTF-8 で計測する。API と同じ 1,100,000 bytes を超える場合は送信待ちの記録前に中止する。上限超過を作る回帰テストでは署名済み返信を 125 件に複製した。これは異常系のサイズ試験であり、125 台の移行や上限の 64 台での成功を意味しない。

## PWA 必須キャッシュ

[PR #568](https://github.com/kenshiro41/veylo/pull/568) の `6cc85d6e` で通常ビルドの必須キャッシュは 48 ファイル、3,675,245 bytes。上限は 50 ファイル以下、3,800,000 bytes 未満。オンライン承認用 QR スキャナーは必要時に取得して整合性を検証する。承認ペイロード、オフライン編集、履歴、インポートの必須キャッシュは維持する。`bun run build` 後の `bun run test:preview --project=pwa tests/pwa/pwa-launch.spec.ts` で必須資産の予算とキャッシュからの再起動を確認した。仮想カメラによる QR 承認は開発サーバーで別途確認した。

## 2027-01-02 ネイティブ耐量子 API のブラウザ互換性

Playwright で Linux 上のローカル合成 HTTPS セキュアオリジンを使い、既定エンジンで `crypto.subtle.generateKey` の抽出不可鍵生成、ML-KEM-768 の `encapsulateBits` / `decapsulateBits`（共有鍵一致）、ML-DSA-65 の署名・検証を確認した。Chromium 159.0.8154.6 はすべて成功した。Firefox 159.0 と WebKit 27.2 は `encapsulateBits` がなく、ML-DSA-65 は `NotSupportedError` になった。現時点でネイティブ API による全ブラウザ共通の置き換えはない。

複数端末 E2E の正しいコマンドは `DEV=true MODE=pq-review bun --bun node_modules/@playwright/test/cli.js test --project=e2e tests/e2e/veylo-multi-device.spec.ts`。Node ランナーでは `import.meta.env` が共有スキーマへ渡らず PQ を通常方式として扱うため、Bun を明示して実行する。この記録はコマンドとブラウザ API の確認結果のみを示し、E2E 全体の成功を意味しない。

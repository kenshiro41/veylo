# 保存予算のローカル検証（[#262](https://github.com/kenshiro41/veylo/issues/262)）

2026-12-26、macOS 27.4 arm64、Bun 1.5.0、Miniflare 5.20261208.1 のローカル workerd。比較元は `5136430`（DB コードは `6c3968f` と同じ）、比較先は本変更の実装コミット `80138fa`。合成データのみを使用した。

## D1 保存と再送

一時的な Vitest ケースで `packages/db/src/db.fixture.ts` の `registerFixtureHooks()`、`register()` を使い、先頭の保管庫に対し `mutation(vaultId)` で異なるページを 100 件作成した。`items.push(bundle.id, mutation)` を 1 件ずつ待ち、同じ配列を同順に再送した。各呼び出し前後の `performance.now()` の差を昇順に並べ 50 番目と 95 番目を採った。各版 1 試行、各 200 件成功。`bun run test db-budget-bench --silent=false`。HTTP・WS や暗号化の所要時間は含まない。

| 操作 | 変更前 p50 / p95 (ms) | 変更後 p50 / p95 (ms) | 差 (ms)       |
| ---- | --------------------- | --------------------- | ------------- |
| 新規 | 4.15 / 11.09          | 4.85 / 6.62           | +0.70 / −4.47 |
| 再送 | 7.11 / 10.02          | 8.31 / 12.65          | +1.20 / +2.63 |

保存ごとに同じバッチ内で SQL が 1 文増え、新規登録では集計 2 行を更新する。再送でも条件判定の負担がある。単発のローカル測定のため速度改善や本番の遅延は推定しない。既存 `scripts/performance/sync-push.ts` は変更前に旧引数で失敗した（#323）。一時コピーで復旧キーに置き換えた試行でも HTTP 500 があり、同スクリプトの結果は採用しなかった。

## 合格条件と再検証

- `bun run test packages/db/src/db.test.ts packages/db/src/db-history.test.ts` で残り 1 件への同時保存、再送、別利用者の保存、時間枠の更新、共有への帰属、履歴の索引利用を検査する。上限到達時は新規行と両集計が一緒にロールバックされる。
- `bun run test:cloudflare` の同時添付ケースでは 2 端末からの PUT のうち 1 件が成功し 1 件は 429。R2 に残るのは 1 件で、成功分の再送は許可し、時間枠更新後の再試行で 2 件になった。
- `bun run test tests/vault-sync-recovery.test.ts apps/web/src/application/sync/page-socket.test.ts` で Chromium 上の未送信暗号文と再送 ID の保持を確認する。本番の負荷・課金・配信ピークは未計測。

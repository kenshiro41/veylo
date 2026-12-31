# D1 の期限検索と Trash GC（2026-12-31）

[Issue #463](https://github.com/kenshiro41/veylo/issues/463) の `6220c4e658a28f0f81169595ac5b065777e92b8f` と `3fe15bfaeb8ebc8f75ae1393cbccc73c6b0ac6a9` を比較した。Linux WSL2、Bun 1.5.0、Miniflare 5.20261216.0 のローカル D1 で各条件 1 回。合格条件は取得件数・完了件数を保ち、読取行数・D1 文数を削減すること。

| 操作                               |       変更前 |    変更後 | 結果                             |
| ---------------------------------- | -----------: | --------: | -------------------------------- |
| 期限切れの認証チャレンジの ID 検索 | 1,000 行読取 | 11 行読取 | ともに 10 件                     |
| 定期 Trash GC                      |     D1 33 文 |   D1 2 文 | ともに R2 削除 32 回、完了 32 件 |

## 再現条件

`bun --preload ./scripts/bun-compat.ts <計測スクリプト>` で `tests/fixtures/d1.ts` の `initD1` と `d1` を使用。全移行を適用し、操作ごとに以下の差だけを切り替えた。

- `auth_challenges` に有効期限が昇順で異なる合成行を 1,000 件投入。期限が早い 10 件を含む境界を指定し、`SELECT id FROM auth_challenges WHERE expires_at <= ?` の `meta.rows_read` を比較。変更前は `auth_challenges_expiry` を削除し、変更後は再作成した。
- 合成アカウントの個人保管庫に未完了の `attachment_retirements` を 32 件用意。各版の `drainTrashAttachments` に成功する R2 削除スタブを渡し、D1 の prepare 回数と削除回数を集計。完了行数は実行後に別途確認し、次の試行前に全件を未完了へ戻した。

部分失敗時の再試行と削除対象の照合は統合テストで検証。ブラウザ、実環境の CPU・課金、実 R2 の待ち時間、通知遅延は未計測。

# PQ 端末移行の API 容量

Issue #274 の 64 台構成をローカルで計測した。対象上限は `packages/shared/src/requests.ts` の `MAX_API_BODY_BYTES`（1,100,000 bytes）。

## 条件と手順

- 実行日: 2027-01-02、Linux / Bun 1.5.0 / Vite Plus Test 5.1.2、ローカル実行。
- `apps/api/src/integration/api-pq-migration.test.ts` と `apps/web/src/application/devices/pq-migration.test.ts` の crypto / schema 利用を参考に、一時テスト `apps/api/src/integration/.pq-capacity-temp.test.ts` を作成して実行後に削除した。
- `setupSyncedVault` で個人 vault を 1 件作成し、旧 ECDSA 署名・ECDH 鍵と新 PQ 端末鍵を 64 台分それぞれ生成した。1 台を coordinator とし、残る 63 台について固有の旧・新鍵ペアで `signMigrationPeer` を実行した。63 件すべて `verifyMigrationPeer` を通過した。
- 実際の recovery key から新 recovery key への vault rotation を行い、recovery public key、旧 recovery key による移行署名、新 recovery key による recovery signature、移行 transcript に対する device proof を生成した。
- 64 台それぞれを宛先に、新アクセス鍵を含む device grant を生成した。API の `keysUpdateSchema` で body を parse し、各 grant を対応する固有端末鍵で unwrap して新 vault access key と一致することを確認した。
- `JSON.stringify(body)` の UTF-8 byte length を測定した。測定は 1 回。個人 vault 1 件、shared workspace なし。

## 結果

| 指標                     |                 実測 |
| ------------------------ | -------------------: |
| 端末 identity            |                   64 |
| 署名済み migration reply |                   63 |
| device grant             |                   64 |
| JSON body                |      1,006,777 bytes |
| API body 上限            |      1,100,000 bytes |
| 上限までの余裕           | 93,223 bytes（8.5%） |
| API schema parse         |                 成功 |
| grant の実鍵 unwrap      |         64 / 64 成功 |

## 判定と制約

この構成の JSON serialization は API body 上限内で、schema parse も成功した。サイズは推定ではなく、生成した JSON の UTF-8 byte length の実測値。

これは serialization と schema の受け入れ確認であり、HTTP `/api/keys` の実リクエスト、session / DB 状態を含む API handler 全体の受け入れ確認ではない。recovery signature と device proof は実鍵で生成したが、API handler 上での recovery-change 検証・DB 更新は測定していない。worker 実行時間、通信 RTT、shared workspace や workspace recovery wrap を含む容量も未計測。端末鍵や暗号文そのものは記録していない。

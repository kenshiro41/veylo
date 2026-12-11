# 共有鍵配布のリクエスト容量

[#218](https://github.com/kenshiro41/veylo/issues/218) の端末別配布を検証した。比較元は Antigravity の途中実装で、チェックポイントを各 Grant に含めていた。比較先は同じ Grant と署名済みチェックポイントを一度だけ送るレビュー実装。両方を同じ合成データから UTF-8 JSON として直列化した。

- 2026-12-11、Linux x86_64、ローカル Bun 1.4.5 の Web Crypto
- 共有鍵世代 1 → 2、合成ワークスペース 1 件、端末とメンバーの数は同数
- `rotateWorkspaceForMembers` が出力する同じ履歴・暗号化名を使用。各条件で新規の操作 ID を使って `signWorkspaceCheckpoint` と `createWorkspaceKeyGrants` を 5 回実行し、`workspaceRotateSchema` でチェックポイントを一つ送る形式を検証
- 両形式のバイト数は `TextEncoder.encode(JSON.stringify(body)).byteLength` で取得。旧構造の比較には `createWorkspaceKeyGrants` が返す完全な Grant の配列を用い、新構造は送信時に各 Grant からチェックポイントを省く

| 配布端末数 | Grant ごとに複製した場合 | 共通チェックポイント 1 件 | 新形式の生成・検証中央値 |
| ---------- | -----------------------: | ------------------------: | -----------------------: |
| 1          |                  5,077 B |                   3,426 B |                   1.7 ms |
| 8          |                 64,773 B |                  15,837 B |                   7.1 ms |
| 32         |                744,117 B |                  58,389 B |                  27.7 ms |
| 64         |              2,793,205 B |                 115,125 B |                  55.6 ms |

64 台の有効な配布要求をスキーマが受理することを確認した。D1 バッチは配列を JSON パラメーターとして渡すため、端末数に応じて SQL の変数個数が増えない。ローカル workerd では 3 アカウントでの配布、失効、残存メンバーの複数端末受領を確認した。64 台での workerd 書き込み時間、実機、実環境 D1 の負荷は未計測。

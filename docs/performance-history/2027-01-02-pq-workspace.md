# PQ Workspace 共有鍵更新 workerd ローカル測定（2027-01-02）

## 条件

Issue [#274](https://github.com/kenshiro41/veylo/issues/274)、比較基準 `54325e55`。Linux 6.18.58.1-microsoft-standard-WSL2 x86_64、Bun 1.5.0、Miniflare 5.20261217.1 で測定した。各モードを同じローカル環境で 1 回ずつ実行した。

既存の `scripts/worker-runtime-workspace-rotation.test.ts` が Miniflare/workerd 上で行う 3 アカウント・4 端末のシナリオを対象とした。招待と参加、署名済み共有鍵更新、複数端末への grant 配布・受領、削除、再参加、再配布を通過する。PQ 実行では suite header を欠く write が `CLIENT_UPDATE_REQUIRED` で拒否されることも確認する。

## 結果

| モード    | 200 応答の rotate HTTP 呼び出し | request JSON 合計 | 平均 request JSON | 平均 HTTP 呼び出し時間 |
| --------- | ------------------------------: | ----------------: | ----------------: | ---------------------: |
| classical |                               8 |      51,993 bytes |     6,499.1 bytes |               23.84 ms |
| pq-review |                               8 |     381,231 bytes |    47,653.9 bytes |               26.47 ms |

PQ の request JSON は classical の約 7.33 倍だった。どちらも 8 件には同じ rotation の replay 呼び出し 1 件を含む。応答が 200 の呼び出しだけを集計し、意図的に改変した rotation request の 400 応答は除いた。JSON サイズは UTF-8 の HTTP body のみで header を含まない。時間はローカル `request()` dispatch 開始から response 受領まで。サイズと時間の一時計測コードは測定後に削除した。

## 合否基準と再現

この確認での合否基準は、既存シナリオが classical / pq-review の両方で成功し、PQ 時に suite header のない write が拒否され、署名済み grant の配布・受領、replay、削除後のアクセス拒否、再参加・再配布まで既存 assertion を通過すること。CLI コマンドはこのシナリオを再実行するもので、性能計測を再現する専用ベンチマークではない。

```sh
bun test --preload ./scripts/bun-compat.ts scripts/worker-runtime-workspace-rotation.test.ts
DEV=true MODE=pq-review bun test --preload ./scripts/bun-compat.ts scripts/worker-runtime-workspace-rotation.test.ts
```

## 範囲と制約

これは単一ローカル環境・各モード 1 回の回帰確認と参考測定であり、実環境の性能評価や本番公開の可否を示すものではない。反復測定による分散・信頼区間、負荷時の挙動、Cloudflare 上のネットワーク・実行コストは測っていない。CPU 使用率・CPU 時間も未計測である。実ネットワーク操作や Cloudflare デプロイは行っていない。

# ADR: 暗号化 Yjs 同期の更新粒度とスナップショット戦略

> 履歴アーカイブ（2026-11-26 時点で保存）。以下は過去の複数の計測・設計検討の記録であり、現在の仕様・実行手順・性能保証ではありません。性能検証はリポジトリの [AGENTS.md](../../AGENTS.md) と [performance-verify Skill](../../.agents/skills/performance-verify/SKILL.md) に従ってください。過去のリモート計測手順は自動実行対象ではありません。

この ADR は採用時点の比較・設計判断を記録します。旧 D1 テーブル・トリガーを含む記述は当時の前提です。現行の永続化・同期契約は [ARCHITECTURE.md](../ARCHITECTURE.md) と [SYNC_STATE_MACHINE.md](../SYNC_STATE_MACHINE.md) を正本とします。

- ステータス: 承認済み・実装完了（方式 C 採用）
- 関連 Issue: [#1 [P0][Sync] 暗号化Yjs同期の更新粒度とスナップショット戦略を再評価する](https://github.com/kenshiro41/veylo/issues/1)
- 対象バージョン: `0.1.85`

## 1. 背景と課題

従来の Veylo のメモ本文同期は、毎回以下の構造で暗号化アイテム（`EncryptedItem`）全体を生成・保存・配信していました。

1. `Y.encodeStateAsUpdate(doc)`（Yjs V1 非圧縮スナップショット）を base64url 化し、JSON 内 `crdt: { v: 1, base, state }` に格納
2. 一部の経路で `Y.Map("page")` 上に `blocks` が残存し、`crdt.state` とページ本文配列の双方がスナップショットを肥大化
3. `encryptItem` が平文 JSON の UTF-8 バイト列を圧縮せずそのまま AES-256-GCM で暗号化

単一ページの編集履歴（履歴テキスト・delete set・BlockNote 構造）が蓄積すると、1 回の保存・WebSocket 配信・D1 `items` / `item_revisions` / `sync_events` 行サイズ・差分同期バッチ回数が増加し、D1 1 行サイズ目安（約 1 MB 以内）や転送帯域を圧迫する懸念がありました。

一方で、単純に「CRDT 差分（delta）イベントのみを送る方式」へ全面移行すると、サーバーが平文 CRDT を解釈・圧縮できない E2EE / ゼロ知識要件のもとで、以下の設計課題が新たに発生します。

- 409 競合時にサーバーの最新イベントだけでは欠落した中間デルタ鎖を再構築できず、追加の取得往復が必要になる
- 途中のデルタ破損（`SA-02` 隔離）や欠損時に依存チェーン全体の整合性管理が必要になる
- 鍵ローテーション・outbox 再暗号化・暗号化バックアップ・`items` 自己完結性の契約が変わる

本 ADR では 4 戦略をローカルの実 D1 / Durable Objects / WebSocket ランタイム（Miniflare / workerd）上で同一条件比較し、方式 A/B/C の採否を決定します。

## 2. 計測条件・再現手順・未計測範囲

### 2.1 計測環境と再現コマンド

- 実行環境: `darwin` / `arm64` / `Bun 1.4.5`（workerd + Miniflare D1 / Durable Objects / WebSocket、および `PERF-01` では Playwright Chromium）
- ベース比較基準コミット（ベンチマークスクリプト内記録値）: `3dee0f312d27f9d1714e851164fa9711655b3ca9`

#### A. 4 戦略比較ベンチマーク（新規追加）

```bash
bun --preload ./scripts/bun-compat.ts scripts/performance/crdt-sync-strategy.ts
```

各戦略で同一の 40 段落構成の BlockNote 相当 `Y.Doc` を用い、実 Worker / DO / D1 / WS 経由で以下の 4 シナリオを測定しています（各シナリオはタイミング測定 `details=false` と D1/DO/WS プロファイル `details=true` の 2 回実行）。

- `continuousTyping`: 30 回の連続編集保存（端末 A 保存 → DO 経由で端末 B へ配信 → 収束検証）
- `longLivedPage`: 300 回の履歴蓄積（10 版ごとに新規 clientID 再生成）後の定常 30 編集と D1 サイズ増加量
- `concurrentTwoDevice`: 端末 A の 2 連続先行更新に対し端末 B が古い版から 10 ラウンド衝突（409 競合解決・再保存・双方向収束検証）
- `longOfflineRecovery`: オフライン中に 100 バージョン進行した状態からの `pull` 差分同期回復（収束検証）

#### B. 既存 E2E 同期ベンチマーク（`PERF-01` 前後比較）

```bash
PERF_ITEMS=100 PERF_DEVICES=3 PERF_SAMPLES=2 PERF_IDLE_MS=1000 PERF_MODE=profile bun run perf
```

注: 変更前計測の過程で `0007_sweet_tattoo.sql` 以降の列追加に追従していなかった `scripts/performance/runtime.ts` のシード SQL と、ゲート UI 文言・selective WS `history` 追跡が古くなっていた `scripts/performance/run.ts` を修正したうえで、同一ハーネスで変更前後を比較しました。

### 2.2 計測済み範囲と未計測の Cloudflare 本番指標

- **ローカル環境で実測した指標**: Miniflare / workerd 上の D1 SQL 呼出し回数（`d1Calls`）・読み書き行数（`d1RowsRead` / `d1RowsWritten`）・SQLite データベースページ基準の D1 ストレージ増分（`d1StorageDeltaBytes` / `history300D1Bytes` / `steady30D1Bytes`）、Durable Objects 請求リクエスト係数（`doBillableRequests`）、WebSocket ペイロードバイト数（`wsPayloadBytes`）、単一暗号化アイテム長（`lastItemBytes` / `steadyItemBytes`）、ブラウザ E2E レイテンシ（`PERF-01`）。
- **本ベンチマークで未計測の指標（Cloudflare 本番実測待ち）**: Cloudflare 本番エッジの地理的 RTT・モバイル回線ジッター、Cloudflare D1 / Workers Paid・Free プランにおける実課金ユニットとリージョン間レプリケーション遅延、本番多数の同時接続下での DO Hibernation メモリ消費、複数実機（低メモリ端末含む）での Argon2id + deflate 体感 CPU 時間。

## 3. 比較対象と定量評価結果

### 3.1 4 戦略の定義

| 戦略                    | 更新粒度                                  | CRDT 符号化                   | アイテム圧縮                                                               | `Y.Map("page").blocks` |
| ----------------------- | ----------------------------------------- | ----------------------------- | -------------------------------------------------------------------------- | ---------------------- |
| **Baseline**            | 全状態スナップショット（自己完結）        | Yjs V1 (`crdt.v = 1`)         | なし（生 UTF-8 JSON）                                                      | 残存                   |
| **方式 A**              | 全状態スナップショット（自己完結）        | Yjs V1 (`crdt.v = 1`)         | なし（生 UTF-8 JSON）                                                      | 削除                   |
| **方式 C（採用）**      | 全状態スナップショット（自己完結）        | Yjs V2 (`crdt.v = 2`)         | クライアント bounded deflate + V2圧縮                                      | 削除                   |
| **方式 B プロトタイプ** | V2 増分デルタ + `K=20` 毎チェックポイント | 差分: V2 delta / 基準: V2圧縮 | クライアント bounded deflate（256 B 以上で縮小時、delta 本体は非二重圧縮） | 削除                   |

### 3.2 `scripts/performance/crdt-sync-strategy.ts` 比較表（40 段落ページ・実測値）

#### シナリオ 1: `continuousTyping`（連続 30 編集）

| 指標                              | Baseline         | 方式 A             | 方式 C（採用）       | 方式 B プロトタイプ |
| --------------------------------- | ---------------- | ------------------ | -------------------- | ------------------- |
| 保存〜配信遅延 p50 / p95 (ms)     | 12.75 / 16.74    | 8.85 / 13.33       | 5.60 / 7.25          | 3.19 / 6.43         |
| 末尾暗号化アイテムサイズ (B)      | 68,862           | 45,016 (-34.6%)    | 9,101 (**-86.8%**)   | 969 (-98.6%)        |
| WS 総ペイロード (B)               | 3,998,585        | 2,567,759 (-35.8%) | 527,027 (**-86.8%**) | 82,651 (-97.9%)     |
| D1 ストレージ増分 (B)             | 4,050,944        | 2,629,632 (-35.1%) | 540,672 (**-86.7%**) | 90,112 (-97.8%)     |
| D1 calls / rowsRead / rowsWritten | 90 / 1,350 / 360 | 90 / 1,350 / 360   | 90 / 1,350 / 360     | 90 / 1,350 / 360    |
| DO billable requests              | 1.5              | 1.5                | 1.5                  | 1.5                 |

#### シナリオ 2: `longLivedPage`（300 版履歴蓄積後・定常 30 編集）

| 指標                              | Baseline          | 方式 A              | 方式 C（採用）         | 方式 B プロトタイプ |
| --------------------------------- | ----------------- | ------------------- | ---------------------- | ------------------- |
| 定常遅延 p50 / p95 (ms)           | 16.66 / 21.14     | 13.95 / 17.40       | 7.69 / 11.47           | 3.32 / 6.80         |
| 定常アイテムサイズ (B, timing)    | 108,216           | 84,401 (-22.0%)     | 18,250 (**-83.1%**)    | 985 (-99.1%)        |
| 定常アイテムサイズ (B, profile)   | 108,240           | 84,357 (-22.1%)     | 18,209 (**-83.2%**)    | 985 (-99.1%)        |
| 300 版蓄積時 D1 増分 (B, timing)  | 52,617,216        | 38,289,408 (-27.2%) | 8,241,152 (**-84.3%**) | 1,269,760 (-97.6%)  |
| 定常 30 版 D1 増分 (B, timing)    | 6,467,584         | 5,070,848 (-21.6%)  | 1,105,920 (**-82.9%**) | 147,456 (-97.7%)    |
| WS 総ペイロード (B)               | 6,443,644         | 5,011,714 (-22.2%)  | 1,084,858 (**-83.2%**) | 137,466 (-97.9%)    |
| D1 calls / rowsRead / rowsWritten | 90 / 19,290 / 360 | 90 / 19,290 / 360   | 90 / 19,290 / 360      | 90 / 19,290 / 360   |

#### シナリオ 3: `concurrentTwoDevice`（2 端末同時編集・10 回 409 競合）

| 指標                                | Baseline          | 方式 A             | 方式 C（採用）       | 方式 B プロトタイプ                 |
| ----------------------------------- | ----------------- | ------------------ | -------------------- | ----------------------------------- |
| 競合収束 p50 / p95 (ms)             | 45.05 / 50.28     | 30.84 / 37.92      | 20.80 / 27.40        | 13.81 / 21.86                       |
| 競合時の追加取得往復                | **0**             | **0**              | **0**                | **10**（毎回欠損鎖を再取得）        |
| WS 送受フレーム数 (sent / received) | 40 / 40           | 40 / 40            | 40 / 40              | **50 / 50** (+25%)                  |
| DO billable requests                | 2.0               | 2.0                | 2.0                  | **2.5** (+25%)                      |
| D1 calls / rowsRead / rowsWritten   | 120 / 1,460 / 360 | 120 / 1,460 / 360  | 120 / 1,460 / 360    | **130 / 1,700 / 360** (+16.4% read) |
| WS 総ペイロード (B)                 | 5,186,373         | 3,278,599 (-36.8%) | 675,496 (**-87.0%**) | 136,135 (-97.4%)                    |

#### シナリオ 4: `longOfflineRecovery`（100 版オフライン後復帰）

| 指標                                | Baseline  | 方式 A             | 方式 C（採用）       | 方式 B プロトタイプ |
| ----------------------------------- | --------- | ------------------ | -------------------- | ------------------- |
| 同期完了時間 (ms)                   | 601.34    | 389.83             | 181.67 (**-69.8%**)  | 28.80               |
| ストリーム取得往復数 (`roundTrips`) | 8         | 5                  | **1**                | **1**               |
| D1 calls / rowsRead                 | 8 / 2,256 | 5 / 1,590          | 1 / 612 (**-72.9%**) | 1 / 612 (-72.9%)    |
| DO billable requests                | 0.4       | 0.25               | **0.05**             | **0.05**            |
| WS 総ペイロード (B)                 | 7,207,742 | 4,822,342 (-33.1%) | 976,067 (**-86.5%**) | 151,982 (-97.9%)    |

### 3.3 `PERF-01` E2E 変更前後比較（小規模 1 段落メモ・100 件・3 端末・2 サンプル）

| シナリオ           | 変更前 p50 (ms) | 変更後 p50 (ms)   | 変更前 WS 総 bytes | 変更後 WS 総 bytes | 増減率     |
| ------------------ | --------------- | ----------------- | ------------------ | ------------------ | ---------- |
| `saveMemo`         | 66.29           | 69.25 (+4.5%)     | 4,468              | 3,412              | -23.6%     |
| `continuousTyping` | 1,900.48        | 1,525.50 (-19.7%) | 18,517             | 11,337             | **-38.8%** |
| `fanoutSave`       | 586.26          | 589.00 (+0.5%)    | 7,980              | 4,344              | **-45.6%** |
| `offlineRecovery`  | 891.90          | 881.38 (-1.2%)    | 9,586              | 4,804              | **-49.9%** |
| `concurrentEdit`   | 854.03          | 866.51 (+1.5%)    | 104,625            | 49,837             | **-52.4%** |

`saveMemo` と `continuousTyping` における `yjsSnapshotBytes`（p50）も、`446 → 311 B`（-30.3%）、`743 → 392 B`（-47.2%）へ縮小し、変更による不自然なレイテンシ悪化は発生しませんでした。

## 4. 決定と設計根拠

### 4.1 採用: 方式 C（Yjs V2 + 不要 `blocks` 削除 + bounded deflate + 自己完結スナップショット）

1. **実問題サイズにおける 83〜87% の削減効果**: 現実的な 40 段落ドキュメントで定常アイテム長 `108 KB → 18 KB`、300 版履歴 D1 増分 `52.6 MB → 8.2 MB`、オフライン 100 版復帰往復 `8 回 → 1 回`・`d1RowsRead` `-72.9%` を達成。
2. **自己完結性の維持**: すべての `EncryptedItem`（D1 `items` / `item_revisions` / `sync_events`・IndexedDB・outbox・バックアップ）が単体で復号・検証・競合解決可能であり、D1 スキーマ、Trigger（`item_revisions` / `sync_events` / 一覧投影）、DO WS プロトコル、暗号・バックアップ形式バージョンに破壊的変更が不要。
3. **409 競合時のゼロ追加ラウンドトリップ**: 上表のとおり、方式 B では 409 発生ごとに追加の D1 読み取り・DO 請求・WS 往復が増えますが、方式 C は既存の 409 単発応答だけで即座に 3-way CRDT マージできます。
4. **暗号・認証境界との親和性**: deflate は常に平文 JSON 化後・AES-256-GCM 暗号化直前に適用し、展開は AES-GCM タグ + AAD 検証の成功後かつ 4 MiB ストリーミング上限付きで実行するため、信頼できない未認証入力を解凍器に通しません。

### 4.2 将来方式 B（増分デルタ + チェックポイント）を再評価するための完全設計

将来、さらに高い頻度・大規模文書の同期が必要になった場合に備え、ゼロ知識を保った方式 B のプロトコル契約を以下に定義します。

1. **暗号化ペイロード契約**:
   - 各更新は引き続き `EncryptedItem`（`encryptItem`）で封印し、サーバー・D1・DO へ平文や CRDT 構造を一切露出させません。
   - 平文 JSON は `kind: "checkpoint"`（既存の自己完結形式と同等、周期 `K` ごと、初回版、競合解消時、またはチェーン上限到達時）と `kind: "delta"`（`{ kind: "delta", v: 2, base, baseVersion, checkpointVersion, delta }`）に区別します。
2. **サーバー・D1・DO の非平文不変条件**:
   - サーバーはマージを実行しません。`sync_events` / `item_revisions` への保存時、新規設ける軽量メタ列（`is_checkpoint`, `checkpoint_version`）に対して単調性と参照先チェックポイントの実在性（CAS トランザクション内の存在チェック）だけを検証します。
   - 履歴保持上限や GC（`purge` / `prune`）は、アクティブ端末の現在カーソルまたは最新スナップショットより新しいデルタ鎖が参照する最古の `checkpoint_version` をピン留めし、孤立デルタを作らない制約を必須とします。
3. **409 競合・ギャップ補填**:
   - 409 応答に最新 `item` だけを含めても前バージョンが `delta` なら再構築できないため、クライアントは自分の最後に適用した版または `checkpoint_version` から最新版までのストリームを再取得し（ベンチマーク上 `+1 roundTrip / conflict`）、全デルタを順適用してマージし、競合解消コミット自体をチェックポイントとして発行（自己回復とチェーン短縮を兼務）します。
   - オフライン端末が自身のカーソルより進んだ版を取得する場合、サーバーは対象ページにおける要求開始点直近のチェックポイント版以降から順に返却するか、`maxDeltaChainLength` を超えた時点でクライアントが自動チェックポイント化するルールを設けます。
4. **`SA-02` 隔離・鍵ローテーション・バックアップ**:
   - **隔離（`SA-02`）**: ある `delta` が改ざん・破損している場合、後続する同ページの `delta` はチェックポイントまで適用不能となるため、ページ単位でチェックポイント到達または手動修復まで未適用イベントごと隔離保持する必要があります。
   - **鍵ローテーション・再暗号化 / バックアップ**: `upgradeQueuedItems` や全件再暗号化・暗号化バックアップ書出しは、該当アイテムの `checkpoint + 以降 delta` をメモリ上で一度状態合成（コンパクション）し、自己完結チェックポイントとして単一鍵世代で再封印する必要があります（旧鍵世代混在による復元不能を防止）。

### 4.3 方式 B を再検討する定量トリガー

以下のいずれかが本番観測で継続的に確認された場合、方式 B の段階導入（上記の D1 スキーマ・チェックポイント固定化・compaction 実装を含む）を再評価します。

1. **定常圧縮済みアイテム長**: 実利用ページにおける方式 C の定常 `EncryptedItem` サイズの中央値または p95 が **約 100 KB〜250 KB** を日常的に上回り（例えば数千ブロックや長大テーブルを含む文書）、D1 行サイズ上限制約（目標 ~1 MB 以内）への余裕が 4 倍未満になった場合
2. **D1 / Workers 課金・帯域ボトルネック**: Cloudflare 本番の実課金指標で、方式 C による ~83–87% 削減後も `sync_events` の D1 書き込みバイト量・行サイズまたは WebSocket エグレス帯域が無料枠・課金予算の支配的コストとなった場合
3. **ストレージ階層の見直し**: チェックポイントおよびデルタ本体を D1 行から Durable Object SQLite または R2 チャンクへ逃がすアーキテクチャ変更（別 ADR 対象）と同時実装できる条件が整った場合

## 5. 実装・互換性・マイグレーション

### 5.1 実装内容

- [`packages/crypto/src/payload.ts`](../../packages/crypto/src/payload.ts) & [`packages/crypto/src/index.ts`](../../packages/crypto/src/index.ts):
  - `fflate`（v0.8.3）を用いて `compressBytes` / ストリーミング `decompressBytes` / `encodeItemPayload` / `decodeItemPayload` を実装。
  - `encodeItemPayload` は UTF-8 JSON 長が `256` B 以上かつ deflate 後に縮小する場合に限り、`[0x00, 0x01]` 2 バイトヘッダ + deflate バイト列を送出。小さい JSON や圧縮不能データは生 UTF-8 JSON のまま維持（後方・前方とも単一判定で識別）。
  - `decodeItemPayload` は先頭 2 バイトが `[0x00, 0x01]` の場合のみストリーミング展開（`fflate.Inflate` で展開後サイズ累積 `MAX_ITEM_PLAINTEXT_BYTES = 4 MiB` を超えた瞬間および末尾破損・不正ストリームで `SyntaxError` を送出、処理バッファを `finally` でゼロ化）。
  - AES-256-GCM AAD・鍵ラップ・`cryptoVersion: 1` envelope・ランダム IV 規約は不変。
- [`apps/web/src/application/pages/page-crdt.client.ts`](../../apps/web/src/application/pages/page-crdt.client.ts) & [`apps/web/src/application/pages/vault-reading.client.ts`](../../apps/web/src/application/pages/vault-reading.client.ts):
  - `snapshotPage` は `crdt: { v: 2, base, state }`（`Y.encodeStateAsUpdateV2` → `compressBytes` → base64url）を生成。
  - `applySnapshotState` は `crdt.v === 1`（`Y.applyUpdate`）と `crdt.v === 2`（`decompressBytes` → `Y.applyUpdateV2` → `.fill(0)`）の双方を受理し、旧形式から新形式への段階的移行と 2 端末混在収束を保証。
  - `prepareBody` は単一トランザクション内で `Y.Map("page").delete("blocks")` を実行し、過去版に埋め込まれた重複 `blocks` を自然に除去。
  - `clonePage` を公開し、`mergePage` および `vault-reading.client.ts` の競合候補生成で `snapshotPage` 圧縮・展開の再実行を回避。
  - `assertSnapshotFits` で実出力 `encodeItemPayload(candidate)` + 16 B GCM tag がエンコード後上限（`maxContentLength * 3 / 4`）に収まることを保存前に検査。

### 5.2 後方互換性と移行境界

- **読み取り互換**: 既存の `v: 1` 非圧縮アイテム・`item_revisions`・v1 バックアップ・未送信 outbox 項目はそのまま復号・マージ可能。
- **混在期挙動**: 旧クライアントと新クライアント（または旧バックアップ復元データ）が混在した場合、方式 C へ更新されたノードだけが `crdt.v = 2` を書き込む一方、受信側は `v = 1` / `v = 2` の両方を適用できるため、漸進的アップグレードでデータ消失は起きない（注: `v = 2` を生成する新クライアントのデータを未更新の旧クライアントは読めないため、デプロイ時の PWA 更新サイクルに依存）。
- **既存テストとの整合**: 回帰テスト（`packages/crypto/src/payload.test.ts`、`apps/web/src/application/pages/page-crdt.test.ts`、`tests/vault-sync-crdt-strategy.test.ts`、`tests/vault-sync-integrity.test.ts`）で更新/受信、ACK 消失再試行、逆順/重複配信、409 衝突、50 版長期オフライン復帰、`SA-02` 破損/過剰展開ボム隔離、鍵ローテーション、混在バックアップ復元を検証済み。

## 6. セキュリティ分析

1. **Zip-Bomb / DoS 耐性**: `decompressBytes` はチャンク単位のストリーミング展開（`fflate.Inflate`）を用い、展開総バイト数が `MAX_ITEM_PLAINTEXT_BYTES`（4 MiB）を超過した時点でコールバックから即時エラーを送出し、全体を一括メモリ確保しません。空配列・未終端・破損 DEFLATE ストリームはすべて `SyntaxError` として拒否され、既存 `SA-02` 隔離フローへ安全に引き渡されます。
2. **復号・認証順序（Authenticate-then-Decompress）**: 圧縮展開は必ず `decryptItem` 内の WebCrypto AES-256-GCM 認証タグおよび完全 AAD（`veylo` / version / purpose / `vaultId` / `id` / `revisionId` / `keyVersion` / `updatedAt` / `deleted`）の検証成功後に実行されます。未認証の改ざんバイト列が `fflate` に渡ることはありません。
3. **一時平文メモリのゼロ化**: `encodeItemPayload` / `decodeItemPayload` / `applySnapshotState` は圧縮前バイト列・展開後バイト列の一時 `Uint8Array` を `try/finally` 内で `.fill(0)` します（JS 文字列や GC の限界は既存 `SECURITY.md` と同様）。
4. **暗号文長サイドチャネル（CRIME / BREACH 考慮）**: 暗号化前の圧縮により暗号文サイズは平文のエントロピー・反復度に応じた長さを持ちます。Veylo の脅威モデル（[SECURITY.md](../SECURITY.md)）ではアイテムサイズ自体を秘匿対象外としており、同一アイテム内に検証外の第三者任意入力と別ユーザーの秘密が同居する HTTP ヘッダー等の圧縮オラクル構造を持たないため、E2EE 安全性の設計仮定と整合します。

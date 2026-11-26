# 保存容量と利用量のモデル（#17）

対象は `94a7b8f4b8c2b79df9e0fa0a7d7b768edcb9e249` の v0.1.101。2026-11-26、Linux x86_64、Python 3.12.3、SQLite 3.45.1、Bun 1.4.5。#1 は自己完結する暗号化スナップショットの圧縮、#4 は API の実行負荷、#28 は D1 の重複保存を扱った。ここでは保持量、復帰時に残すデータ、予算を扱う。[#17](https://github.com/kenshiro41/veylo/issues/17) · [#1](https://github.com/kenshiro41/veylo/issues/1) · [#4](https://github.com/kenshiro41/veylo/issues/4) · [#28](https://github.com/kenshiro41/veylo/issues/28)

## 実装済みの制限

| 対象    | 現行の保存経路と制限                                                                                                                                                                                                                                                                                              | 総量管理                                                                                                                                                               |
| ------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| D1      | `0008` で `items` と `item_revisions` を廃止。現在状態・各版・差分・再送照合で `sync_events` の同じ行を使う。通常の HTTP と同期 WS の入力は 1,100,000 B。本文の Base64 は 1,000,000 文字、一覧用メタデータは 8,192 文字。差分取得は 100 件または約 1,000,000 B まで。進行を保証するため単独の超過イベントは返す。 | DB 全体のサービス上限がある。利用者・ワークスペース別の履歴予算と自動回収は未実装。削除は tombstone の追記。                                                           |
| R2      | ブラウザーは平文 5 MiB/件、添付 HTTP 本文は 7,100,000 B/件。暗号化 JSON を R2 に条件付き PUT してから D1 登録を確定し、取得は登録済みキーを経由する。負けた並行 PUT や登録失敗では、その試行が作成した未登録オブジェクトを `finally` で回収する。                                                                 | 保有バイト・添付数の予算、継続的な差分棚卸し、登録済み添付の削除 API は未実装。処理中断や後始末の失敗は孤立を残し得る。                                                |
| DO / WS | Hibernation API を使う。接続時の通常 API は IP、同期フレームはセッション、端末承認フレームは別のセッション用キーで制限する。本番設定は各キー 300 回/60 秒。同期フレームは 1,100,000 B、端末承認は文字列 64 文字まで。同期クライアントは接続後と 60 秒ごとなどにアプリケーションの `ping` を送る。                 | Rate Limiting は拠点別の近似値。同期と端末承認のルームにアプリ側の同時接続予算はない。基盤上限は DO あたり 32,768 接続で、実用上限は CPU・メモリ・配信先数に依存する。 |

参照先は [D1 マイグレーション](../../packages/db/migrations/0008_medical_human_torch.sql)、[同期 Repository](../../packages/db/src/index.ts)、[共有スキーマ](../../packages/shared/src/index.ts)、[HTTP 入力制限](../../apps/api/src/index.ts)、[添付ルート](../../apps/api/src/sync/sync-routes.ts)、[同期ルーム](../../apps/api/src/sync/page-room.ts)、[端末承認ルーム](../../apps/api/src/devices/device-room.ts)、[本番設定](../../apps/web/wrangler.prod.jsonc)、[Rate Limiting](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/)、[DO WebSocket 上限](https://developers.cloudflare.com/durable-objects/api/state/#acceptwebsocket)。

端末のバックアップは現在のローカルアイテム、自端末の検証済み添付、必要に応じて再取得した参照先をエクスポートする。ローカルキャッシュ済みの未参照添付も含まれ、エクスポート・復元画面のファイルサイズ上限は 64 MiB。大容量時のクライアントバックアップは #49、全サーバー履歴と R2 の整合した復元は #18 で追跡する。毎時の既存 cron は認証・招待の期限切れに適用する。[バックアップ実装](../../apps/web/src/application/backup/backup.client.ts) · [期限切れ掃除](../../packages/db/src/accounts.ts) · [#49](https://github.com/kenshiro41/veylo/issues/49) · [#18](https://github.com/kenshiro41/veylo/issues/18)

DO は接続中だけ必要な認可・購読メタデータを WebSocket に関連付けてハイバネーションを越えて保持する。本サービスの履歴は D1 に保存し、DO の SQLite にページ本文を保存する経路はない。接続メタデータのシリアライズ上限は基盤で 16 KiB/接続。[WebSocket Hibernation API](https://developers.cloudflare.com/durable-objects/best-practices/websockets/#websocketserializeattachment)

## ワークロードと費用

各行は独立した合成ワークロードで、定常時の 1 保管庫・1 同期ルームを想定する。1 版の `S` は圧縮・暗号化・Base64 化後に SQLite へ格納する JSON 全体のサイズ。10% を一覧変更として、本体と 3 索引、一覧変更時の部分索引から、確定 `N` 版の書込みを `4N + ceil(N/10)` と見積もる。同じ mutation の再送は保存行を増やさない。差分は全本文を読む側の想定で、1 ページ `min(100, max(1, floor(1000000/S)))` 件。戻り値の行数とページ数を算出できるが、課金上の読取行には候補行の走査や認可クエリ等も含まれる。

読み取り課金の感度を見るため、全本文の HTTP 差分取得では 1 ページの 102 候補 + 最大 100 本文 + 認可・関連読取の仮予算 50 を `252 行/ページ` と置く。HTTP 保存も請求に含める場合は、過去の隔離環境で記録した 19 行/保存を参考に `19N` を加える。実行計画・別経路・再試行に依存するため、D1 Row Metrics で実値に置き換える。保存ペースは均一とし、アカウント数は後から掛け合わせる。[#28 の隔離環境計測](2026-11-26-baseline-history.md#issue-28-の同期履歴の集約)

| ワークロード             | 保持日数 / 確定保存/日 / S | 同期間の保存行（索引込み書込） | 暗号化 JSON 合計 | 全本文の差分ページ（課金読取の仮予算） |
| ------------------------ | -------------------------- | ------------------------------ | ---------------- | -------------------------------------- |
| 典型                     | 30 / 50 / 4 KiB            | 1,500 (6,150)                  | 6.144 MB         | 15 (3,780 行)                          |
| 高頻度                   | 30 / 2,000 / 32 KiB        | 60,000 (246,000)               | 1,966.080 MB     | 2,000 (504,000 行)                     |
| 長期オフラインからの復帰 | 90 / 200 / 16 KiB          | 18,000 (73,800)                | 294.912 MB       | 296 (74,592 行)                        |

最大 HTTP/WS 入力を毎回使う場合の受信量は `N×1,100,000 B`。D1 の物理量は保存用 JSON のほか、テーブル・索引・SQLite の余白も含む。下のコマンドは現行マイグレーションを空の SQLite に適用し、同じ行構造と JSON サイズで各条件を 1,000 行ずつ挿入する。計測した DB 増分をワークロードへ比例換算するため、テーブルの成長・他のテーブル・移行時の余白・バックアップを含む本番 DB の見積もりには別の余裕が必要。容量予算は実測の DB サイズで管理する。

| ワークロード             | 1,000 行での DB 増分（実測） | 期間全体の物理増分（推計） |
| ------------------------ | ---------------------------- | -------------------------- |
| 典型                     | 4,784,128 B                  | 7,176,192 B                |
| 高頻度                   | 33,456,128 B                 | 2,007,367,680 B            |
| 長期オフラインからの復帰 | 17,072,128 B                 | 307,298,304 B              |

```sh
python3 - <<'PY'
import json
import sqlite3
from pathlib import Path
from uuid import UUID

samples = 1000
for days, saves, size in [(30, 50, 4096), (30, 2000, 32768), (90, 200, 16384)]:
    db = sqlite3.connect(":memory:")
    db.execute("PRAGMA foreign_keys = ON")
    for path in sorted(Path("packages/db/migrations").glob("*.sql")):
        db.executescript(path.read_text())
    owner, vault = (str(UUID(int=i)) for i in (1, 2))
    db.execute("INSERT INTO users (id, bundle, created_at) VALUES (?, '{}', 0)", (owner,))
    db.execute("INSERT INTO vaults (id, user_id, kind, key_version, updated_at) VALUES (?, ?, 'workspace', 1, 0)", (vault, owner))
    before = db.execute("PRAGMA page_count").fetchone()[0]
    envelope = {"iv": "A" * 16, "data": "A" * 64}
    for i in range(samples):
        item = str(UUID(int=i % 100 + 100))
        mutation = str(UUID(int=i + 1000))
        payload = dict(id=item, vaultId=vault, revisionId=mutation, cryptoVersion=1,
                       keyVersion=1, updatedAt=0, deleted=False, navigation=envelope,
                       wrappedKey=envelope, content={"iv": "A" * 16, "data": ""})
        payload["content"]["data"] = "A" * (size - len(json.dumps(payload, separators=(",", ":"))))
        encoded = json.dumps(payload, separators=(",", ":"))
        assert len(encoded.encode()) == size
        db.execute("""INSERT INTO sync_events
            (user_id, vault_id, mutation_id, item_id, version, ciphertext, workspace_id, navigation_changed)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)""",
            (owner, vault, mutation, item, i // 100 + 1, encoded, vault, int(i < 100)))
    assert db.execute("SELECT count(*), sum(navigation_changed) FROM sync_events").fetchone() == (samples, 100)
    pages = db.execute("PRAGMA page_count").fetchone()[0] - before
    delta = pages * db.execute("PRAGMA page_size").fetchone()[0]
    print(sqlite3.sqlite_version, size, delta, round(delta / samples * days * saves))
    db.close()
PY
```

R2 と DO は 30 日の請求期間で比較する。長期オフラインの行では復帰した月に滞留添付と本文をまとめて送り、オンライン側の保存は同月の 6,000 版を使う。R2 の `U` は登録成功、`O` は未登録のまま残った PUT、`T` は正常な同一 PUT 再送、`D` はファイル取得、`F` は保存後の 1 オブジェクトのサイズ。最大入力に近いファイルを見積もるときは `F` に約 7.1 MB を置く。追加保持量の予算は `(U+O)×F` を月初から保存した場合の GB-month。平常ルートの Class A は `U+O`、Class B は `U+O+2T+D`。並行登録・ネットワーク再試行や棚卸しを追加する場合は実行回数を加算する。削除は無料操作でも、その前の照合や LIST には操作予算が必要。

| ワークロード             | U / O / T / D / F            | 追加 R2 保持量の予算 | R2 Class A / B |
| ------------------------ | ---------------------------- | -------------------- | -------------- |
| 典型                     | 20 / 1 / 2 / 100 / 2 MiB     | 42 MiB               | 21 / 125       |
| 高頻度                   | 150 / 3 / 15 / 1,000 / 6 MiB | 918 MiB              | 153 / 1,183    |
| 長期オフラインからの復帰 | 120 / 2 / 6 / 120 / 2 MiB    | 244 MiB              | 122 / 254      |

DO の `C` は同時接続、`h` は接続時間/日、`g` は接続回数/台/日、`N` は月の保存、`W` は一覧または選択中ページの WS 読取フレームの仮予算。全本文の HTTP 差分取得は DO を呼ばない。アップグレード `G = 30Cg`、アプリケーションの受信 `M = 30C×60h + G + N + W` として、各保存に HTTP 通知 `H` が最大 1 回追加される条件（`0 ≤ H ≤ N`）で、請求リクエストは `G + H + M/20`。送信フレームはリクエスト課金の対象外だが、1 回の保存で `C` を上限に配信先が増える。照合フレームは WS プロトコルの ping とは別に扱う。実行時間の感度は、各イベントが占有する時間を仮に 50 ms と置いて `0.128×0.05×(G+N+M)` GB 秒。実際には同一 DO 内の重複時間、hibernate 可能時の待機、保留 I/O が影響する。1 ルームの 30 日連続稼働は `0.128×86400×30 = 331776` GB 秒。端末承認など他ルームの稼働は個別に加算する。

| ワークロード             | C / h / g / W    | G / M         | DO 請求リクエストの予算（`H=N`、切り上げ） | 50 ms 仮定の GB 秒（切り上げ） |
| ------------------------ | ---------------- | ------------- | ------------------------------------------ | ------------------------------ |
| 典型                     | 2 / 8 / 1 / 30   | 60 / 30,390   | 3,080                                      | 205                            |
| 高頻度                   | 8 / 12 / 2 / 300 | 480 / 233,580 | 72,159                                     | 1,882                          |
| 長期オフラインからの復帰 | 3 / 8 / 1 / 296  | 90 / 49,586   | 8,570                                      | 357                            |

2026-11-26 時点の公式料金で、以下の利用量をアカウント全体で集計する。3 ワークロードをそれぞれ単独で新規アカウントに置いた場合、初月の想定追加料金はいずれも $0（Workers Paid の基本料金 $5/月と対象外のメーターは別）。高頻度の例では Free の 1 DB 上限 500 MB に、空の状態から約 7.5 日で達する推計。Free の日次上限と DB 個別上限はそれぞれ判定する。

| 対象        | 費用の計算に使う枠と単価（USD）                                                                                                                                                                                                    |
| ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| D1          | Free は 500 MB/DB、5 GB/アカウント、読取 500 万行/日、書込 10 万行/日。Paid は 10 GB/DB、1 TB/アカウント。月あたり読取 250 億行、書込 5,000 万行、5 GB-month を含み、超過はそれぞれ $0.001/100 万行、$1/100 万行、$0.75/GB-month。 |
| R2 Standard | 月あたり 10 GB-month、Class A 100 万、Class B 1,000 万。日次ピークの平均から GB-month を算出し、請求単位を切り上げる。超過は $0.015/GB-month、$4.50/100 万 A、$0.36/100 万 B。                                                     |
| DO          | Free は 100,000 リクエスト/日、13,000 GB 秒/日。Paid は月あたり 100 万リクエスト、400,000 GB 秒を含み、超過を請求単位に切り上げて $0.15/100 万リクエスト、$12.50/100 万 GB 秒。                                                    |

超過額はメーターごとの `max(0, 利用量 − 含まれる枠)` を請求単位で割り、各サービスの端数処理を適用して単価を掛けた合計。例えば Paid アカウントで D1 の課金対象が 9 GB-month、R2 Standard が 12.3 GB-month、DO が 950,000 GB 秒になり、他のメーターが枠内なら、追加分は D1 が `4×$0.75 = $3`、R2 が `3×$0.015 = $0.045`、DO が `1×$12.50 = $12.50`。

[D1 料金](https://developers.cloudflare.com/d1/platform/pricing/) · [D1 制限](https://developers.cloudflare.com/d1/platform/limits/) · [R2 料金](https://developers.cloudflare.com/r2/pricing/) · [DO 料金](https://developers.cloudflare.com/durable-objects/platform/pricing/) · [Workers 料金](https://developers.cloudflare.com/workers/platform/pricing/)

## 検証範囲

実装上の保持と回収は [アーキテクチャ](../ARCHITECTURE.md#保存と回収の方針)、予算を超えそうな場合の判断は [監視手順](../OBSERVABILITY.md#保存容量と接続の予算) を参照。今回はアプリ・スキーマの変更がないため、GC の新設時に必要な回帰試験は採用条件として記録した。

`bun run test:cloudflare` はローカル workerd / Miniflare 5.20261103.0-beta で 6 ファイル・25 件成功、失敗・スキップ 0、終了コード 0。D1 の移行と欠落時の拒否、再接続時の差分と冪等再送、R2 バインディングでの共有・認可を確認した。`bun test --preload ./scripts/bun-compat.ts scripts/security-audit-storage.test.ts` は 2 件成功、失敗・スキップ 0、終了コード 0。並行登録後にコミット済みの R2 オブジェクトが保持されることを確認した。容量サンプルは上の SQLite コマンドで 3 条件を再現した。Chromium はこの容量計測に使っていない。

`bun run test --project browser tests/vault-sync-recovery.test.ts tests/vault-attachment-recovery.test.ts apps/web/src/application/backup/backup.test.ts` は Chromium 159.0.8154.6 で 3 ファイル・24 件成功、失敗・スキップ 0、終了コード 0。復帰・添付の再取得・バックアップの既存契約を確認した。

未測定は、本番 DB のサイズ・増加率・請求読取行、バケットの使用量・孤立件数・操作課金、ルームの同時接続ピーク・エッジ CPU・DO 実行時間と実請求、公開先のプラン・WAF・アラート、実データの D1/R2 復元。Cloudflare の負荷試験、リモート書込み、復元、アラート設定は行っていない。

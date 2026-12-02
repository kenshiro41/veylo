# Issue #125 Vitest Node project 並列度と Miniflare/D1 fixture の最適化

## 測定環境と基準

- **対象 Issue**: [#125](https://github.com/kenshiro41/veylo/issues/125)
- **基準 commit**: `a793c6cb3a7a9237cc5cfaae581ad471834c8dd6` (`main`, 2026-12-02 JST)
- **変更内容**:
  - [tests/fixtures/d1-migrations.ts](../../tests/fixtures/d1-migrations.ts): 各 `.sql` マイグレーションファイル内の複数ステートメントをファイル単位で `db.batch()` 実行へ変更（ファイル順・ステートメント順・ファイル単位のトランザクション境界を維持）
  - [vite.config.ts](../../vite.config.ts): `node` project に `pool: "threads"` を設定し、ルート `test.maxWorkers` に `Math.min(12, availableParallelism())` を設定（`isolate: true`・coverage・Browser Mode 設定・`package.json` `version: 0.1.105` は維持）
  - [tests/fixtures/d1.node.test.ts](../../tests/fixtures/d1.node.test.ts): `applyMigrations` のファイル順・ロールバック・`initD1()` 失敗時 dispose・100 bind parameter 制限・`d1.batch()` 原子性の回帰テストを追加（3 件）
- **依存バージョン**（`bun install --frozen-lockfile` 後、`bun.lock` sha1: `be360f503ab17b811f36934a2256415f5bbd37db`）:
  - Bun: `1.4.5`
  - Vite Plus: `1.8.0` / Vitest: `5.1.1` / `@vitest/coverage-v8`: `5.1.1` / `@vitest/browser-playwright`: `5.1.1`
  - Miniflare: `5.20261123.1-beta`
  - Playwright CLI: `1.65.1`
- **ローカル環境**: Linux `6.18.58.1-microsoft-standard-WSL2` (`x86_64`) / 24 論理 CPU / 23 GiB RAM（`taskset -c 0,1` および `taskset -c 0-3` で 2 / 4 CPU 条件を再現計測）
- **PR CI 基準ランナー**（[run #46853502266](https://github.com/kenshiro41/veylo/actions/runs/46853502266) / [job #143370211019](https://github.com/kenshiro41/veylo/actions/runs/46853502266/job/143370211019)、PR #158、`headSha: 4c37122e0908dd0f3e456f93a360ac04e97ab385`）:
  - `kenshiro41/veylo` は private リポジトリのため GitHub Actions `ubuntu-latest`（`ubuntu-26.04` image `20261122.9.1`、2 vCPU / 7 GiB RAM）
  - `unit-tests` job 全体: `267s`（`09:52:01Z` -> `09:56:28Z`）
  - `bun run test` ステップ: Vitest Duration `131.86s`（`124 files, 1292 tests`、tests 83%, import 10%, worker 4%, transform 2%、38 workers spawned · ~297ms each）
  - CI Node project 内訳（38 ファイル / 434 テスト、ファイル時間合計 `30,093ms`）: `packages/db/src/*.test.ts` の 8 ファイルが `25,678ms`（Node 合計の **85.3%**）を占め、最長は `db-device-keys.test.ts` (`4,360ms`) と `db-devices.test.ts` (`4,088ms`)。DB 以外の最長は `payload.node.test.ts` (`936ms`)、`css-modules-build.test.ts` (`542ms`)、`api-device-keys.test.ts` (`435ms`)、`core.test.ts` (`398ms`)。

## ボトルネック計測

### 1. Vitest 5.1.1 の既定並列度

`node_modules/vitest/dist/chunks/index.ER9afepi.js` の `getDefaultMaxWorkers(false)` は `Math.max(availableParallelism() - 1, 1)` を返す。2 vCPU の GitHub Actions `ubuntu-latest` ランナーでは既定 `maxWorkers` が **1** となり、Node project 39 ファイルが完全直列実行され、Browser Mode も 1 ページ制限になっていた。

### 2. D1 fixture / migration マイクロ計測（3 試行中央値）

12 SQL ファイル・計 82 ステートメント（`packages/db/migrations/`）に対するローカル計測結果（`miniflare@5.20261123.1-beta`）:

| 方式                                    | `new Miniflare()` | `getD1Database` | ファイル読込 | SQL 実行 | `dispose()` | 合計（中央値） | 備考                                                                                         |
| --------------------------------------- | ----------------: | --------------: | -----------: | -------: | ----------: | -------------: | -------------------------------------------------------------------------------------------- |
| 逐次 `prepare().run()` (82 回、現行)    |             0.7ms |         226.8ms |        2.2ms |  727.8ms |      11.7ms |    **969.2ms** | RPC 82 往復が支配的                                                                          |
| ファイル単位 `db.batch()` (12 回、採用) |             0.7ms |         214.1ms |        2.2ms |  172.6ms |      10.2ms |    **399.8ms** | 実行 **-555.2ms (-76.3%)**、D1 1 ファイル=1 TX と等価                                        |
| 全ファイル一括 `db.batch()` (1 回)      |             0.4ms |         213.1ms |        1.5ms |  102.2ms |      10.2ms |    **327.4ms** | ファイル境界のロールバック意味が変わるため不採用                                             |
| `db.exec()`                             |                 - |               - |            - |        - |           - |       **失敗** | `D1_EXEC_ERROR: Error in line 1: CREATE TABLE attachments (: incomplete input: SQLITE_ERROR` |

`tests/fixtures/d1.ts` の `Query.run()` は既に `db.batch([stmt])` を使用しており、単体計測（100 回 insert: `batch` `1361.4ms` vs `prepare.run` `1701.3ms`、100 回 select: `batch` `1053.1ms` vs `prepare.all` `1226.6ms`）でも `prepare.run()` より高速だったため変更不要とした。

### 3. Node project ファイル別計測（2 CPU `taskset -c 0,1`、JSON reporter）

基準 (`a793c6cb`, `forks`, `maxWorkers=1`) は 39 ファイル・438 テストで合計 `15,578ms`、うち `packages/db/src/*.test.ts` 8 ファイルが `13,820ms`（**88.7%**）。変更後 (`d1-migrations` バッチ化 + `threads` + `maxWorkers=2`) では 39 ファイル合計 `13,177ms`、DB 8 ファイルは `10,951ms`（**-2,869ms**、各ファイル -48ms〜-827ms 短縮）。非 DB 上位は `payload.node.test.ts` (`250ms -> 368ms`)、`api-device-keys.test.ts` (`213ms -> 276ms`)、`core.test.ts` (`193ms -> 233ms`)、`css-modules-build.test.ts` (`174ms -> 211ms`) でいずれも小さく、worker 起動コストも ~300ms/fork から ~65ms/thread へ低下した。

## 変更前後の比較（ローカル計測）

`/usr/bin/time -v` による経過時間（wall time）・User+Sys CPU 時間・最大 RSS の中央値（および最小–最大幅）。**ローカルの 2 CPU 比較は CI の直接再現ではなく、実 CI 値と区別する。**

### Node project 単独（`bun run test --project node`、39 ファイル・438 テスト）

| CPU / 構成                            | モード | 試行 (失敗) | Wall 中央値 (範囲)        | CPU (user+sys) 中央値 | Peak RSS 中央値 |
| ------------------------------------- | ------ | ----------: | ------------------------- | --------------------: | --------------: |
| 2c 基準 (`forks`, `mw=1`)             | cold   |       1 (0) | 37.64s                    |                 39.1s |         308 MiB |
| 2c 基準 (`forks`, `mw=1`)             | warm   |       3 (0) | **29.78s** (29.13–35.00s) |                 30.3s |         206 MiB |
| 2c バッチのみ (`forks`, `mw=1`)       | warm   |       3 (0) | 25.14s (24.42–25.54s)     |                 27.1s |         209 MiB |
| 2c `threads`, `mw=1`                  | warm   |       3 (0) | 21.54s (20.86–21.76s)     |                 22.8s |         312 MiB |
| 2c `forks`, `mw=2`                    | warm   |       3 (0) | 15.61s (14.80–15.92s)     |                 26.8s |         210 MiB |
| 2c `threads`, `mw=2` (**採用設定**)   | cold   |       1 (0) | 13.62s                    |                 23.5s |         483 MiB |
| 2c `threads`, `mw=2` (**採用設定**)   | warm   |       3 (0) | **12.70s** (12.62–13.90s) |             **22.3s** |         376 MiB |
| 2c `threads`, `mw=4`                  | warm   |       3 (0) | 12.51s (12.01–13.00s)     |                 24.1s |         492 MiB |
| 2c `vmThreads`, `mw=2`                | warm   |   1 (**1**) | 10.74s (2 ファイル失敗)   |                 19.9s |         795 MiB |
| 4c 基準 (`forks`, `mw=3`)             | warm   |       3 (0) | **11.59s** (11.32–12.18s) |                 32.1s |         236 MiB |
| 4c `threads`, `mw=4` (**採用設定**)   | warm   |       3 (0) | **7.11s** (7.07–7.81s)    |             **24.2s** |         543 MiB |
| 24c 基準 (`forks`, `mw=23`)           | warm   |       3 (0) | **7.60s** (7.54–7.74s)    |                 56.8s |         263 MiB |
| 24c `threads`, `mw=23` (上限なし)     | warm   |       3 (0) | 10.54s (10.36–12.52s)     |                 66.5s |        1402 MiB |
| 24c `threads`, `mw=8`                 | warm   |       3 (0) | 5.12s (5.03–5.16s)        |                 35.7s |         821 MiB |
| 24c `threads`, `mw=12` (**採用設定**) | warm   |       3 (0) | **5.70s** (5.53–5.97s)    |             **44.6s** |        1057 MiB |

### 全 UT（`bun run test`、Node 39 + Browser 87 = 126 ファイル・1299 テスト）

| CPU / 構成                            | モード | 試行 (失敗) | Wall 中央値 (範囲)                       | CPU (user+sys) 中央値 | Peak RSS 中央値 |
| ------------------------------------- | ------ | ----------: | ---------------------------------------- | --------------------: | --------------: |
| 2c 基準 (`forks`, `mw=1`)             | cold   |       1 (0) | 120.42s                                  |                 74.6s |        1019 MiB |
| 2c 基準 (`forks`, `mw=1`)             | warm   |       3 (0) | **113.61s** (112.32–117.55s)             |                 69.3s |         585 MiB |
| 2c `threads`, `mw=1` (既定)           | warm   |       3 (0) | 160.12s (125.03–163.66s)                 |                 82.1s |         644 MiB |
| 2c `threads`, `mw=2` (**採用設定**)   | cold   |       1 (0) | **99.25s**                               |                 80.7s |        1098 MiB |
| 2c `threads`, `mw=2` (**採用設定**)   | warm   |       3 (0) | **83.52s** (82.71–84.13s)                |             **60.7s** |         697 MiB |
| 2c `threads`, `mw=3`                  | warm   |   3 (**3**) | 81.05s (`ui-local-save.test.ts` timeout) |                 61.0s |         748 MiB |
| 2c `threads`, `mw=4`                  | warm   |   3 (**3**) | 82.18s (`ui-local-save.test.ts` timeout) |                 63.3s |         806 MiB |
| 4c 基準 (`forks`, `mw=3`)             | warm   |       3 (0) | **53.90s** (53.71–54.58s)                |                 78.8s |         613 MiB |
| 4c `threads`, `mw=4` (**採用設定**)   | warm   |       3 (0) | **48.95s** (48.19–49.47s)                |             **67.7s** |         889 MiB |
| 4c `threads`, `mw=6`                  | warm   |   3 (**3**) | 50.41s (`ui-local-save.test.ts` timeout) |                 70.8s |         982 MiB |
| 24c 基準 (`forks`, `mw=23`)           | warm   |       3 (0) | **29.07s** (28.88–29.42s)                |                140.6s |         769 MiB |
| 24c `threads`, `mw=6`                 | warm   |       3 (0) | 32.28s (31.12–32.74s)                    |                106.7s |        1186 MiB |
| 24c `threads`, `mw=8`                 | warm   |       3 (0) | 30.24s (30.09–30.44s)                    |                116.6s |        1179 MiB |
| 24c `threads`, `mw=12` (**採用設定**) | warm   |       3 (0) | **28.50s** (28.08–28.92s)                |            **123.1s** |        1364 MiB |

## 採否判断と不変条件

- **採用**:
  1. **ファイル単位の `db.batch()` マイグレーション**: 各 `.sql` ファイルを単一バッチとして D1 に送信。`packages/db/migrations/` 内の全 12 ファイルはいずれも `PRAGMA foreign_keys = OFF` や明示的 `BEGIN/COMMIT` を含まないため D1 のファイル単位トランザクションと意味が一致し、同一ファイル内で失敗した場合も直前ステートメントがロールバックされることを `d1.node.test.ts` で回帰検証した。
  2. **Node project `pool: "threads"` + `maxWorkers: Math.min(12, availableParallelism())`**: 2 CPU 全 UT で wall time **-26.5% (-30.1s)**・CPU **-12.4%**、4 CPU で **-9.2%**・CPU **-14.1%**、24 CPU で **-2.0%**・CPU **-12.4%** を達成し、全環境で 0 件失敗・`isolate: true` 維持。
- **不採用**:
  - `pool: "vmThreads"`: Bun 1.4.5 上で `css-modules-build.test.ts` (`import.meta.require is not a function`) と `api-client.test.ts` (`DOMException` / `Error` 判定不一致) の 2 ファイルが失敗し、RSS も 795 MiB 以上に達したため不採用。
  - `db.exec()`: 複数行 `CREATE TABLE` で `D1_EXEC_ERROR` となり失敗。
  - 全ファイル一括 `db.batch()`: ファイル単位のロールバック境界が失われるうえ、ファイル単位バッチとの差が ~72ms/init と小さいため不採用。
  - 論理 CPU 数を超える `maxWorkers` (`3/4` on 2c、`6` on 4c): Browser Mode の同時ページ数が増えて UI の自動保存タイマーを飢餓させ、`apps/web/src/ui/ui-local-save.test.ts` が 3/3 回タイムアウトしたため不採用。
  - 上限なし `threads` (`maxWorkers=23` on 24c): 23 スレッドの Miniflare 同時起動で 10.54s・1.4 GiB RSS に劣化したため上限 `12` を設定。
  - D1 のモック化・`isolate: false`・テスト間での DB 状態共有: テスト独立性と実 workerd 保証を維持するため不採用。

## PR CI 計測結果

PR [#216](https://github.com/kenshiro41/veylo/pull/216)（コミット `718d3e5`、[`pr-tests.yml` run #46875919590](https://github.com/kenshiro41/veylo/actions/runs/46875919590) / [unit-tests job #143442245850](https://github.com/kenshiro41/veylo/actions/runs/46875919590/job/143442245850)、`ubuntu-26.04` 2 vCPU ランナー）での実測結果と基準 CI（run #46853502266）との比較:

| 指標                            |                      基準 CI (run #46853502266, PR #158) |                        変更後 CI (run #46875919590, PR #216) |                 増減 |
| ------------------------------- | -------------------------------------------------------: | -----------------------------------------------------------: | -------------------: |
| テスト対象件数                  |                  124 files / 1,292 tests (Node 38 / 434) |                      127 files / 1,302 tests (Node 40 / 441) | +3 files / +10 tests |
| `unit-tests` job 全体 wall time |                           267s (`09:52:01Z`–`09:56:28Z`) |                           **234s** (`11:55:41Z`–`11:59:35Z`) |    **-33s (-12.4%)** |
| `bun run test` ステップ時間     |                    133.14s (`09:54:10.97`–`09:56:24.11`) |                    **109.47s** (`11:57:33.10`–`11:59:22.56`) | **-23.67s (-17.8%)** |
| Vitest Duration                 | 131.86s (tests 83%, import 10%, worker 4%, transform 2%) | **108.16s** (tests 81%, import 11%, worker 4%, transform 4%) | **-23.70s (-18.0%)** |
| Node project 完了スパン         |           48.51s (`09:54:17.17`–`09:55:05.68`, 38 files) |           **32.02s** (`11:57:40.41`–`11:58:12.44`, 40 files) | **-16.49s (-34.0%)** |

- Node project の追加 2 ファイル（`d1.node.test.ts` 3.30s を含む）を抱えたまま Node 完了スパンは 48.51s から 32.02s（-34.0%）へ短縮し、全 Vitest ステップも 133.14s から 109.47s（-23.67s）へ短縮した。
- ※ 単一試行の PR CI 比較であり、基準 PR #158 との間に `main` 側のテスト件数差（+2 ファイル・+7 テスト、および新規 `d1.node.test.ts` +1 ファイル・+3 テスト）を含む。また `ci/semaphoreci/push: Pipeline` 外部ステータスは `main` 未導入の `.semaphore/semaphore.yml` を参照するため対象外（`mergeable: MERGEABLE`）。

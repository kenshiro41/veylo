# Issue #118 Browser Mode 性能調査

## 調査時点

- 比較元: `7b85c9936f09c319a2f4654d54e486cef2ce65c7` (#116 / #127 マージ直後、2026-11-29 JST)。
- 設定上の Browser Mode 対象: 72 ファイル（application 15、UI 22、crypto 8、storage 2、sync 5、tests 20）。実際の収集件数と成功・失敗件数は未計測。
- この調査環境には Bun と依存関係がなく、GitHub への直接 Git 接続も不可。実行時間、CPU/RAM、失敗率の実測値は未取得。以下は静的調査と計測手順であり、高速化の実証ではない。

## 棚卸しと対応順

| 領域 | 確認事項 | 判断 |
| --- | --- | --- |
| import | `use-vault-selector.ts` が状態購読だけに `vault.client.ts` を import。後者は lifecycle、sync、account、devices 等の action を初期化し、BroadcastChannel に listener を登録 | 状態の正本 `vault-state.client.ts` を直接参照する。React の既存 selector テストは維持 |
| import | `tests/vault.fixture.ts` と UI/auth fixture は実 action を使用 | 統合契約のため facade を維持。無理に分割・mock しない |
| fixture | vault/auth fixture は beforeAll で実鍵を作り、各 beforeEach で DB 再作成・解除、afterEach で lock/close/delete | 鍵作成、DB 初期化、解除、後始末を分けて測る。DB や解除済み鍵をテスト間で共有しない |
| UI | `ui.fixture.ts` の workspace は実保存後に lock し、画面から復旧キーで解除 | 実解除を保証するケースと単なる初期状態を必要とするケースを分けて評価する。先に保証を棚卸しし、一律に解除を省かない |
| timers | page/device socket、app lifecycle は既に fake timers を使用 | 重複導入しない |
| 競合 | `tests/vault-sync-tabs-accounts.test.ts` の 20ms と `tests/vault-sync-crdt-strategy.test.ts` の 5ms の待機 | 実ブラウザでの競合/非同期境界。待機の意味を検証し、必要なら明示的な完了シグナルを用いる。時間だけを短縮しない |
| Vite | root と browser project に同じ optimizeDeps 設定（UI TSX を entries、fast-check を include、server-entry を exclude）、preTransformRequests: false | 現設定をベースラインとし、依存再最適化・変換の実測後に entries、include、preTransformRequests を一つずつ比較 |
| CI | ubuntu-latest の全 Vitest 実行。maxWorkers の明示なし | デフォルト・直列・CPU/RAM に応じた worker 数を測定してから調整。PR CI の実行範囲は維持 |

## 計測手順

同じ Linux マシン上に比較元・比較先の独立 worktree を用意し、それぞれ `bun install --frozen-lockfile` と [検証のセットアップ](../VERIFICATION.md#セットアップ) を実施する。Bun、lockfile、Playwright Chromium、OS、CPU 割当、メモリ上限を記録し、他の負荷を停止する。各 worktree で次を実施する。

```sh
git rev-parse HEAD
git hash-object bun.lock
bun --version
bun --bun node_modules/@playwright/test/cli.js --version
bun --bun -e 'import { chromium } from "@playwright/test"; const b = await chromium.launch(); try { console.log(b.version()); } finally { await b.close(); }'
uname -a
nproc
free -h
bun run test --help
```

GNU time のある Bash で、worktree ごとに異なる出力ディレクトリを指定する。標準 CLI でブラウザのみ全件実行し、default と JSON reporter、終了コード、GNU time の CPU 時間・最大 RSS を保存する。cold は使い捨て worktree 内で Vitest と Vite のディスクキャッシュを消した状態（OS のページキャッシュは対象外）、warm は直後に別プロセスで再実行した状態とする。cacheDir が異なる場合は実際のディレクトリを確認する。warm は watch mode の in-memory cache と区別する。

```bash
out="$(mktemp -d)"
printf 'results: %s\n' "$out"
for workers in default 1 2 4; do
  args=()
  if [[ "$workers" != default ]]; then
    args=(--maxWorkers "$workers")
  fi
  for sample in 1 2 3 4 5; do
    bun run test --project browser --clearCache || exit 1
    rm -rf -- node_modules/.vite
    for cache in cold warm; do
      name="$out/$workers-$sample-$cache"
      status=0
      /usr/bin/time -v -o "$name.time" \
        bun run test --project browser "${args[@]}" \
        --reporter=default --reporter=json --outputFile.json="$name.json" \
        > "$name.log" 2>&1 || status=$?
      printf '%s\n' "$status" > "$name.status"
    done
  done
done
```

CPU 割当に応じて worker 候補を追加・削減する。直列は `--maxWorkers 1` のほか `--no-file-parallelism` で別途照合する。全ケースを同時に並行起動せず、順次比較する。GNU time の最大 RSS は Chromium を含む全プロセスの同時メモリ使用量ではない。専用 cgroup v2 の memory.peak / cpu.stat が利用できる場合はプロセスツリー全体を別途観測し、利用不可なら集計 RAM は未計測とする。

## 詳細診断（時間比較とは別実行）

- 標準 reporter の Duration 内訳、ファイル・テスト時間、JSON の成功/失敗/skip を集計する。並列時の各 phase 合計を wall time と混同しない。
- `DEBUG=vite:*` で Vite の依存探索・再最適化・変換の開始終了を確認する。詳細ログは timing 試行から分離する。
- pinned Vitest/Vite Plus の CLI が対応する場合は `--experimental.importDurations.print` を使用する。Browser Mode で得られない項目は未計測とし、Chromium DevTools の Network/Performance と trace で調査する。
- fixture を詳細化する必要がある場合は、各 hook 内の DB 初期化、暗号、解除、後始末の境界を `performance.now()` で個別計測する。鍵・暗号文・復号済みデータは記録しない。ブラウザ起動時間は provider の起動・接続区間を別途計測し、テスト本体と区別する。
- 最終候補は複数回の全件実行、直列、並列、ファイル順 shuffle（seed を記録）で検証。既存の DB、鍵、イベント、タイマーの後始末と fast-check の設定を維持し、失敗があれば原因を調査する。

参照: [Vitest CLI](https://vitest.dev/guide/cli)、[Profiling Test Performance](https://vitest.dev/guide/profiling-test-performance)。

## 比較結果（未計測）

各 worker 数・cold/warm ごとに wall time の中央値、CPU、RAM、テスト件数・失敗試行数と全試行数を記録する。失敗試行を黙って除外しない。改善候補ごとに差分と計測結果を照合し、検出力・分離性が維持され、測定ノイズを超える改善を確認してから採用する。現時点で worker 設定・optimizer・fixture・タイマーの変更は未採用。全件反復・リーク検証・高速化の実証は未完了であり、Issue #118 は close しない。

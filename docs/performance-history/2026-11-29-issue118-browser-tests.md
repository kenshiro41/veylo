# Issue #118 Browser Mode 性能調査

## 調査時点と参考計測

- 現在の比較元: `66ee5aa595c40a4d3855e0880ea5e2d232aff27f` (2026-11-30 JST の main)。以下の初回測定・棚卸しは旧比較元 `7b85c9936f09c319a2f4654d54e486cef2ce65c7` (#116 / #127 マージ直後) の参考記録。新比較元での再計測は未実施。
- [#127 の CI ログ](https://github.com/kenshiro41/veylo/actions/runs/46181381513/job/141091486708): Browser Mode 72 ファイル・653 テスト成功。Vitest 全体の Duration は 93.58 秒（tests 90%、import 6%、worker 4%）。ブラウザのファイル別 Duration 合計は 79.397 秒。合計は wall time ではない。
- 同 CI は Node forks の `child.channel?.unref is not a function` で失敗した。単一試行の参考値であり、成功した全体実行や同条件の cold/warm 比較ではない。
- 72 ファイルのソースを取得し、import、hook、テスト名、待機箇所とプロパティテストを静的に棚卸しした。fixture と長時間ケースは関連する実装も参照した。
- この調査環境には Bun と依存関係がなく、GitHub への直接 Git 接続も不可。変更後の実行時間、CPU/RAM、反復失敗率は未取得。

## 対応

- 状態だけを使う selector は `vault-state.client.ts` を直接 import。実 action を使う統合 fixture の facade は維持。
- UI workspace fixture は実 DB 保存・解除を行うが、準備中の lock と再解除を省く。ロックからの復旧キー入力・UI 解除と保存済み内容は navigation テストで明示検証する。gate setup は既存保管庫の seed を行わない。
- device keys テストは自前の鍵と DB を用意するため、auth fixture の seed と各ケース冒頭の不要な reset を省く。ケース途中の端末切替用 reset は維持。fixture の鍵 map、DB、DOM、global stub の後始末を強化する。
- Web Locks の競合テストは同期 package に移動し、20ms の固定待機を実 held/pending 状態と明示的な解放シグナルに置き換える。CRDT の 5ms 待機は暗号化する時点の Date.now のみ固定し、実暗号化・同期は維持する。
- Notion import の最大ケース（19.181 秒）は 36 MiB の nested ZIP を 16 KiB ごとに処理してタイマーを待機していた。実装の yield を約 8ms の作業予算に変更する。chunk size、入力・展開容量制限、パース処理は維持。単一 chunk/page が予算を超える場合はその処理完了後に yield する。制御された時計と実タイマーで予算内の非 yield、期限到達時の yield、yield 後の予算再設定を検証する。予算値は設計上の初期値で、同条件での改善量は未計測。
- Backup の 10×5 MiB の容量境界ケースは 8.070 秒。実暗号化の保証を維持し、変更後 CI でも Dexie.delete の blocked が Backup・Storage・Sync に残った。該当ケースでは単独の LocalStore に対する暗黙の読み取りトランザクションが末尾にあり、request の完了と transaction の完了が異なることが原因候補。所有する DB の全テーブルを対象とする明示的なトランザクションの完了を待ってから削除し、blocked が発生すればテストを失敗させる。別接続や未完了処理の有無、警告の解消は反復実行で確認する。base64url のバイト変換・実暗号化・DB 処理の寄与は個別計測が必要であり、暗号化の省略や未検証の codec 変更は行わない。
- 既存 fake timers、fast-check 設定、実 IndexedDB・Web Locks・BroadcastChannel の契約を維持。否定アサーションの観測窓を一律に短縮しない。
- Vite の root/browser optimizeDeps（UI TSX entries、fast-check include、server-entry exclude）、preTransformRequests: false、maxWorkers の既定値は測定前に変更しない。実ログの依存キャッシュは `node_modules/.vite/vitest/`。CI の実行範囲は維持する。

最新 main 取り込み後の [CI](https://github.com/kenshiro41/veylo/actions/runs/46357444370/job/141644733594) は 113 ファイル・1142 テスト成功、95.75 秒。Backup/Sync の blocked は観測されなかったが、Storage の v2 移行ケース 1 件と UI settings 2 件、workspace settings の別接続警告が残った。移行ケースも共通 cleanup を使用し、barrier 失敗時も削除を試み、複数所有 DB の失敗を集約する。設定画面の容量見積もりは既存の runtime storage work に登録し、ロック時に完了を待つ。workspace settings の独立 fixture は承認確認で開いた runtime の DB を close せず削除していたため、unmount・lock・close・delete の順序を統一する。UI の警告の解消は未実証。Backup 50 MiB ケースは 12.132 秒、ファイル全体 13.076 秒。暗号化・base64url・DB の内訳および同一 main 条件での比較は未取得。

次の [CI](https://github.com/kenshiro41/veylo/actions/runs/46358524519/job/141648167680) は 114 ファイル・1144 テスト成功、92.53 秒。前回の Storage 移行・UI settings・workspace settings の警告は観測されず、別の device approval と account DB 検証で blocked が各 1 件残った。端末復旧テストは session.approved が先に更新されるため、実復旧 action の完了とその後の同期を待ち、lock/close/delete の順序で終了する。account DB の検証は共通の接続終了処理を使用し、公開 deleteAccountStore と削除後の存在確認を維持する。Backup 50 MiB は 9.100 秒（ファイル全体 9.992 秒）。前回の 12.132 秒・旧参考の 8.070 秒と変動があり、同条件の計測なしでは性能劣化を確定できない。これらの対策後の反復検証は未実施。

次の [CI](https://github.com/kenshiro41/veylo/actions/runs/46359847388/job/141652309439) は 114 ファイル・1144 テスト成功、110.94 秒。前回の device approval / account foreign bundle の blocked は観測されなかったが、自端末失効と空 legacy DB 移行で各 1 件観測された。端末復旧後は新規同期要求ではなく所有 runtime の既存 syncDone を待つ。自端末失効のテストは session 消失ではなく revoke mutation の完了後に呼ばれる close を待つ。legacy snapshot は単一の readonly transaction で全対象テーブルを読み、整合した snapshot と transaction 完了の両方を保証する。今回の変更後の検証は未実施。Backup は 12.134 秒、50 MiB ケース 10.787 秒。比較元の再計測と個別プロファイルは引き続き未取得。

次の [CI](https://github.com/kenshiro41/veylo/actions/runs/46361397474/job/141657129632) は 117 ファイル・1162 テスト成功、110.35 秒。前回の自端末失効・legacy DB の blocked は観測されなかったが、新規同期保管庫作成時の表示名キャッシュ書き込み失敗ケースで 1 件残った。作成 action が background sync を開始するため、共通の auth fixture と端末復旧テストで同一の runtime 所有者を参照し、lock と既存同期の終了後に接続を閉じて削除する。末尾の meta の検証も単一 readonly transaction 内にまとめる。原因の切り分けと警告の解消は未実証。Backup は 11.685 秒、50 MiB ケースは 10.468 秒。同一環境での比較、プロファイル、反復計測は未実施のため追加の性能変更は採用しない。

## 全ファイル棚卸し

以下は #127 の実行ログの件数・ファイル別 Duration（変更前）と静的調査の判断。共有 fixture の変更はその利用側にも影響する。新規テスト 1 件を追加し、Web Locks ケースは移動のみのため、変更後の期待件数は 654 件（実収集未確認）。

- `tests/notion-import.test.ts` — 24 件 / 20085ms。実 ZIP/Markdown/容量境界維持。時間予算による yield と回帰テスト追加。
- `apps/web/src/application/backup/backup.test.ts` — 11 件 / 8919ms。10×5 MiB の暗号化境界と 1001 添付を維持。DB close→delete、鍵破棄。
- `apps/web/src/ui/ui-local-save.test.ts` — 5 件 / 5273ms。共通 workspace fixture の二重解除を排除。実保存維持。
- `apps/web/src/ui/ui-settings.test.ts` — 8 件 / 4983ms。共通 workspace fixture の二重解除を排除。設定操作維持。
- `apps/web/src/ui/ui-page-actions.test.ts` — 7 件 / 4747ms。共通 workspace fixture の二重解除を排除。ページ操作維持。
- `apps/web/src/ui/account/gate-setup.test.ts` — 11 件 / 4093ms。保管庫の seed 不要。UI fixture の seed を無効化。
- `apps/web/src/ui/ui.test.ts` — 5 件 / 3817ms。共通 fixture を利用。実 UI 契約維持。
- `apps/web/src/ui/state-ownership.test.ts` — 8 件 / 2740ms。状態所有権と UI 分離の保証維持。
- `apps/web/src/ui/ui-navigation.test.ts` — 2 件 / 1724ms。ロック後の復旧キー入力・UI 解除・保存内容を明示検証。
- `apps/web/src/application/devices/vault-device-keys.test.ts` — 16 件 / 1537ms。自前の鍵/DB を用意するため不要な seed と初回 reset を排除。
- `apps/web/src/ui/devices/devices.test.ts` — 19 件 / 1517ms。実 DOM / UI 契約維持、個別短縮の根拠なし。
- `packages/crypto/src/crypto-compatibility.test.ts` — 8 件 / 1194ms。実 Web Crypto / 鍵・形式の契約維持。
- `apps/web/src/ui/devices/device-approval.test.ts` — 8 件 / 1091ms。実 DOM / UI 契約維持、個別短縮の根拠なし。
- `apps/web/src/application/account/vault-auth-sessions.test.ts` — 22 件 / 985ms。認証・鍵契約維持、共通 auth fixture の後始末強化。
- `tests/vault-key-lifecycle.test.ts` — 14 件 / 888ms。実鍵・復旧・非同期境界の検証維持。
- `apps/web/src/ui/workspaces/workspace-render.test.ts` — 7 件 / 886ms。実 DOM / UI 契約維持、個別短縮の根拠なし。
- `tests/vault-sync-transitions.test.ts` — 4 件 / 762ms。実非同期遷移・否定アサーションの観測窓維持、短縮未検証。
- `tests/vault-sync-crdt-strategy.test.ts` — 6 件 / 726ms。タイムスタンプ生成のみ Date.now を固定、実 CRDT/暗号維持。
- `apps/web/src/application/pages/page-crdt.test.ts` — 21 件 / 700ms。CRDT とプロパティ検証を維持。
- `tests/vault-sync-integrity.test.ts` — 16 件 / 675ms。実保管庫統合の fixture と契約維持、共通後始末強化。
- `apps/web/src/ui/hooks/use-app-lifecycle.test.ts` — 18 件 / 673ms。既存 fake timers と lifecycle 契約維持。
- `tests/vault-restore.test.ts` — 26 件 / 617ms。実保管庫統合の fixture と契約維持、共通後始末強化。
- `tests/vault-state-isolation.test.ts` — 18 件 / 607ms。実 DB/鍵分離・タイマー後始末の検証維持。
- `tests/vault-outbox.test.ts` — 23 件 / 592ms。実保管庫統合の fixture と契約維持、共通後始末強化。
- `apps/web/src/application/account/vault-passkey-access.test.ts` — 18 件 / 579ms。認証・鍵契約維持、共通 auth fixture の後始末強化。
- `tests/vault-account-switch.test.ts` — 5 件 / 567ms。実保管庫統合の fixture と契約維持、共通後始末強化。
- `tests/vault-concurrency.test.ts` — 14 件 / 549ms。実保管庫統合の fixture と契約維持、共通後始末強化。
- `tests/vault-sync-status.test.ts` — 5 件 / 525ms。実保管庫統合の fixture と契約維持、共通後始末強化。
- `apps/web/src/ui/panels.test.ts` — 6 件 / 485ms。実 DOM / UI 契約維持、個別短縮の根拠なし。
- `apps/web/src/ui/workspaces/workspace-settings.test.ts` — 7 件 / 442ms。実 DOM / UI 契約維持、個別短縮の根拠なし。
- `apps/web/src/ui/account/turnstile.test.ts` — 5 件 / 415ms。実 DOM / UI 契約維持、個別短縮の根拠なし。
- `tests/vault.test.ts` — 16 件 / 390ms。実保管庫統合の fixture と契約維持、共通後始末強化。
- `apps/web/src/application/account/vault-local-passkey.test.ts` — 5 件 / 382ms。認証・鍵契約維持、共通 auth fixture の後始末強化。
- `tests/vault-sync-tabs-accounts.test.ts` — 5 件 / 364ms。Web Locks 専用ケースを sync package に移動、統合ケース維持。
- `apps/web/src/ui/hooks/use-async-action.test.ts` — 5 件 / 314ms。実 DOM / UI 契約維持、個別短縮の根拠なし。
- `tests/vault-sync-recovery.test.ts` — 9 件 / 311ms。実保管庫統合の fixture と契約維持、共通後始末強化。
- `packages/storage/src/storage.test.ts` — 24 件 / 308ms。実 IndexedDB / 永続化契約維持。
- `tests/vault-history-pagination.test.ts` — 6 件 / 304ms。実保管庫統合の fixture と契約維持、共通後始末強化。
- `apps/web/src/ui/primitives/button.test.ts` — 4 件 / 274ms。実 DOM / UI 契約維持、個別短縮の根拠なし。
- `tests/vault-refresh-optimization.test.ts` — 3 件 / 269ms。実保管庫統合の fixture と契約維持、共通後始末強化。
- `tests/vault-workspaces.test.ts` — 10 件 / 256ms。実保管庫統合の fixture と契約維持、共通後始末強化。
- `tests/vault-rotation.test.ts` — 11 件 / 247ms。実保管庫統合の fixture と契約維持、共通後始末強化。
- `packages/sync/src/sync-concurrency.test.ts` — 16 件 / 228ms。実 Web Locks の held/pending と完了シグナルで競合を検証。
- `apps/web/src/application/account/vault-auth.test.ts` — 7 件 / 212ms。認証・鍵契約維持、共通 auth fixture の後始末強化。
- `apps/web/src/application/account/vault-auth-key-changes.test.ts` — 10 件 / 204ms。認証・鍵契約維持、共通 auth fixture の後始末強化。
- `apps/web/src/ui/settings/notion-import.test.ts` — 3 件 / 182ms。UI import 操作維持。
- `apps/web/src/application/sync/page-socket.test.ts` — 13 件 / 181ms。既存 fake timers と WebSocket 契約維持。
- `apps/web/src/application/account/vault-auth-recovery.test.ts` — 6 件 / 178ms。認証・鍵契約維持、共通 auth fixture の後始末強化。
- `packages/sync/src/sync.test.ts` — 12 件 / 175ms。実同期・競合・DB 契約維持、共通 fixture の後始末強化。
- `tests/vault-attachment-recovery.test.ts` — 6 件 / 175ms。実保管庫統合の fixture と契約維持、共通後始末強化。
- `apps/web/src/application/devices/device-socket.test.ts` — 7 件 / 161ms。既存 fake timers と WebSocket 契約維持。
- `packages/sync/src/sync-checkpoints.test.ts` — 16 件 / 160ms。実同期・競合・DB 契約維持、共通 fixture の後始末強化。
- `tests/notion-import-storage.test.ts` — 1 件 / 133ms。実永続化・インポート契約維持。
- `packages/crypto/src/payload.test.ts` — 2 件 / 118ms。実 Web Crypto / 鍵・形式の契約維持。
- `packages/storage/src/accounts.test.ts` — 7 件 / 107ms。実 IndexedDB / 永続化契約維持。
- `packages/sync/src/sync-outbox.test.ts` — 6 件 / 72ms。実同期・競合・DB 契約維持、共通 fixture の後始末強化。
- `apps/web/src/application/observability/error-tracking.test.ts` — 9 件 / 69ms。個別契約維持、追加短縮の根拠なし。
- `apps/web/src/application/account/vault-auth-crdt.test.ts` — 1 件 / 52ms。認証・鍵契約維持、共通 auth fixture の後始末強化。
- `packages/sync/src/sync-batch-recovery.test.ts` — 2 件 / 43ms。実同期・競合・DB 契約維持、共通 fixture の後始末強化。
- `packages/crypto/src/device-keys.test.ts` — 6 件 / 26ms。実 Web Crypto / 鍵・形式の契約維持。
- `apps/web/src/application/account/local-passkeys.test.ts` — 2 件 / 17ms。認証・鍵契約維持、共通 auth fixture の後始末強化。
- `packages/crypto/src/workspace.test.ts` — 9 件 / 14ms。実 Web Crypto / 鍵・形式の契約維持。
- `apps/web/src/ui/editor/editor.test.ts` — 4 件 / 14ms。実 DOM / UI 契約維持、個別短縮の根拠なし。
- `apps/web/src/ui/hooks/use-page-navigation.test.ts` — 11 件 / 12ms。実 DOM / UI 契約維持、個別短縮の根拠なし。
- `apps/web/src/ui/hooks/use-page-links.test.ts` — 4 件 / 11ms。実 DOM / UI 契約維持、個別短縮の根拠なし。
- `packages/crypto/src/crypto.test.ts` — 12 件 / 10ms。実 Web Crypto / 鍵・形式の契約維持。
- `packages/crypto/src/passkey-access.test.ts` — 5 件 / 10ms。実 Web Crypto / 鍵・形式の契約維持。
- `packages/crypto/src/crypto-authentication.test.ts` — 5 件 / 8ms。実 Web Crypto / 鍵・形式の契約維持。
- `apps/web/src/ui/hooks/use-device-notifications.test.ts` — 2 件 / 6ms。実 DOM / UI 契約維持、個別短縮の根拠なし。
- `apps/web/src/ui/hooks/use-vault-selector.test.ts` — 1 件 / 4ms。状態の正本を直接参照する実装に変更、既存購読テスト維持。
- `packages/crypto/src/crypto-primitives.test.ts` — 2 件 / 2ms。実 Web Crypto / 鍵・形式の契約維持。
- `apps/web/src/application/vault-report.test.ts` — 1 件 / 1ms。個別契約維持、追加短縮の根拠なし。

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

各 worker 数・cold/warm ごとに wall time の中央値、CPU、RAM、テスト件数・失敗試行数と全試行数を記録する。失敗試行を黙って除外しない。改善候補ごとに差分と計測結果を照合し、検出力・分離性が維持され、測定ノイズを超える改善を確認してから採用する。fixture とタイマーの候補は実装済みだが、worker 設定・optimizer の変更は未採用。変更後の検証結果に基づいて採否を判断する。全件反復・リーク検証・高速化の実証は未完了であり、Issue #118 は close しない。

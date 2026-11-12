# 実装計画

既存確認: `/home/ken41/veylo` は空。Bun 1.4.3 が利用可能。システム Node.js は未導入。

1. Bun Workspace、Bun ランタイムで Vite+ と TanStack Start / Cloudflare を構成（Node.js 導入不要）。依存を固定し型チェック・ビルド。
2. Astryx のレスポンシブ UI、ライト / ダーク、クライアント専用の保管庫画面。
3. Hono API、Drizzle D1 スキーマ・マイグレーション、Repository。Web Worker の `/api` に統合し同一オリジン化。
4. Argon2id → KEK → VMK → Item Key、AAD 付き AES-GCM、復旧・再ラップ・バックアップ。暗号テスト。
5. Dexie 暗号文ストア、メモ、BlockNote、自動保存、タグ・階層・検索・履歴、暗号化添付。
6. outbox・差分カーソル・CAS・冪等性・競合保持・削除同期。オフライン・同時更新テスト。
7. Passkey 認証、使い捨て challenge、セッション、端末承認 / 失効、暗号化鍵の配布。認証認可テスト。
8. 再認証、ロック、復旧・バックアップ UI、鍵ローテーション。
9. PWA、CSP / CSRF / rate limit、型チェック・Vitest・Playwright・Workers dry run、設計書と運用手順。

各段階で関連するテスト・型チェック・ビルドを実行し、結果は `docs/VERIFICATION.md` に記録する。実環境に依存する検証はローカル検証と区別する。

## 完了記録

2026-11-11: 上記1〜9をローカル環境で実装・検証済み。Node.js を必須にせず Bun で CLI を起動し、Workers の実行は workerd、暗号・IndexedDB テストは実 Chromium を使用する。詳細な成功件数・修正履歴・未検証環境は `VERIFICATION.md` に集約した。公開用の Cloudflare リソースと実ドメインは利用者が設定する。

2026-11-12: パスワード管理機能を廃止し、メモ専用化。旧形式の鍵と暗号文はバックアップ互換のため保持。サイドバーとページ一覧のスクロールバー表示による横ずれを修正。一覧の高さ制限と余白を整理して、プライベートページの縦領域を拡大。

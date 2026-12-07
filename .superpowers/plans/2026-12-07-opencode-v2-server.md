# opencode 2.x サーバ対応 PR 1（AGENT CHAT）実装計画

- 設計: [2026-12-07-opencode-v2-server-design.md](../specs/2026-12-07-opencode-v2-server-design.md)
- ブランチ: `feat/opencode-v2-server`（main から）
- 実機: 作業用フォルダの opencode 2.4.5（XDG_* を作業用フォルダに向けて起動、パスワードは環境変数）と、グローバルの opencode 1.18.32

## Task 1: 実機イベントの fixture を記録する

- 2.x サーバに対して、成功ターン・ツール（成功と失敗）・質問（form.created → 回答）・権限・中断・エラーのイベント列と、それぞれのセッションの履歴（message.list）を記録するスクリプトを作業用フォルダに書く
- 記録結果から location・暗号化された reasoning など不要部分を削り、`src/features/opencode-config/lib/opencode-v2/__tests__/fixtures/*.json` に置く

## Task 2: 依存関係と Rust の env 引数

- `npm i -E @opencode/client@2.4.5`
- `spawn_background_process` に `env: Option<HashMap<String, String>>` を追加（Windows/非 Windows 両方）。既存の呼び出しは `env` を渡さない
- `cargo check`

## Task 3: abortable-fetch

- `abortable-fetch.ts` と単体テスト（中断で読み取りが終わる、中断なしなら素通し、開始前に中断済みなら即座に失敗）

## Task 4: event-translator

- 型: 入力は `@opencode/client` の `OpenCodeEvent`、出力は 1.x の `Event` の形（MDium が読むフィールドだけ）
- 設計 4.5 の表どおりに実装。エラー変換は別関数にして単体テスト
- fixture でテスト: text の全文、ツールの状態遷移、質問、使用量（message.updated）、idle、中断、エラー

## Task 5: history

- 設計 4.6。fixture でテスト

## Task 6: compat-client

- 設計 4.3 の表のメソッドを実装。form の表（formID → sessionID と fields）を持ち、event-translator から登録する
- `OpencodeClientLike` 型を定義（1.x の `OpencodeClient` から使うメソッドを Pick）
- fetch を差し替えてテスト: パス、本文、認証ヘッダー、戻り値の形、エラー変換、エージェント切り替えが必要なときだけ起きること

## Task 7: サーバの判定と起動

- `opencode-server-protocol.ts`: `detectServerProtocol(baseUrl, password, fetch)` → `"v1" | "v2" | "foreign" | "down"`、`basicAuthHeader(password)`、`generateServerPassword()`。単体テスト
- `opencode-server-store`: エントリにパスワードとプロトコルを追加
- `ensureOpencodeServer`: 既存サーバの生存確認、ポート使用中の確認、起動待ちを判定関数に置き換え。起動時に env を渡す。戻り値を `{ baseUrl, protocol, password }` に
- テストの追加・既存テストの修正

## Task 8: useOpencodeChat と呼び出し側

- `doConnect`: プロトコルに応じて 1.x クライアント（認証ヘッダー付き）か互換クライアントを作る
- `_client` と `getOpencodeClient()` の型を `OpencodeClientLike` に
- `useCompletion.ts`・`McpServersSection.tsx`・`git-store.ts` の型を合わせる
- `npx tsc --noEmit`、vitest

## Task 9: 実機確認

- 2.x（作業用フォルダ）: 接続、送信とストリーミング、ツール表示、質問カード（二重にならないこと）、中断、エラー表示、セッション一覧・切り替え・削除、履歴表示、`@` 補完・`/` コマンド・エージェント選択、画像添付、使用量表示
- 1.x（グローバル）: 同じ項目で回帰がないこと（認証ヘッダーの追加を含む）
- 確認は winuse で行い、結果を設計書の末尾に記録する

## Task 10: 仕上げ

- 設計書に実装で分かったことを追記
- PR 作成（PR 2・PR 3 は別ブランチ）

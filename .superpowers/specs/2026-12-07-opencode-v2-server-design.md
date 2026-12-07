# opencode 2.x サーバ対応 設計仕様

- 日付: 2026-12-07
- 対象: opencode 2.x が入っている環境でも AGENT CHAT・組み込みツール・ワークフローの opencode アダプタが動くようにする。1.x の環境は今までどおり動かす
- 前提: PR #35（opencode SDK v2 クライアント移行、0.4.2）。この「SDK v2」は `@opencode-ai/sdk` 1.x 系の `/v2/client` のことで、opencode 本体の 2.x とは別物

---

## 0. 背景

### 症状

opencode 2.x（例: v2.3.0）が入った環境で AGENT CHAT に opencode を選ぶと「エラー: Request is not supported by this version of OpenCode Server」が出て接続できない。

### 原因（実機で確認済み）

- opencode は 2026-11 中旬に 2.x 系を公開した。npm のパッケージ名は `@opencode/cli`、`@opencode/sdk`、`@opencode/client`。旧 `opencode-ai` の latest は 1.19.6 のまま
- 2.x のサーバ API はすべて `/api/...` の下に移った新しい契約で、1.x の API とは互換性がない（公式の移行ガイドにも「意図的な破壊的変更」と明記）
- MDium（`@opencode-ai/sdk` 1.19.5）が呼ぶ `GET /session` に対し、2.x サーバは Web UI の HTML を `200 text/html` で返す。SDK がこれを検出して上のエラーを投げる
- 2.x の `serve` は常に Basic 認証付きで起動する（ユーザー名は `opencode` 固定、パスワードは `OPENCODE_PASSWORD` または `OPENCODE_SERVER_PASSWORD`。未設定ならランダム）。認証なしのリクエストは 401

### 2.x 移行ガイドから分かること

- そのまま動く: 設定ファイル（`opencode.json(c)` の 1.x 形式）、エージェント・コマンド・スキルの定義ファイル、`AGENTS.md`
- 動かない: 1.x のプラグイン実装（`@opencode-ai/plugin` の `tool()` で書いたカスタムツールを含む）。`Plugin.define` と `ctx.tool.transform` で書き直す必要がある
- サーバ API の利用側は `@opencode/client` へ移行するよう案内されている

### 影響範囲

| 機能 | 2.x での状態 |
|---|---|
| AGENT CHAT（接続・送信・ストリーミング・中断・質問・セッション・履歴） | 接続できない |
| `@` ファイル補完・`/` コマンド補完・エージェント一覧 | 接続できないため使えない |
| MCP 設定の稼働中サーバへの同期 | 同上 |
| Git パネルのコミットメッセージ生成 | 同上 |
| 組み込みカスタムツール 11 個（rag_search、folder_glob/grep、rag_status、rag_update_index、convert_office_docs、vba_list/pull/push/run、xlsx_read） | 読み込まれない |
| 組み込みプラグイン | 読み込まれない |
| ワークフローの opencode アダプタ（agent-runner） | サーバ起動・API とも 1.x 前提 |

---

## 1. 方針

### 1.1 分割（利用者決定）

3 つの PR に分ける。

1. **PR 1: AGENT CHAT を 2.x サーバにつなぐ**（本書の主対象）。接続・認証・送信・ストリーミング・中断・質問・セッション・履歴・補完・MCP 同期・コミットメッセージ生成
2. **PR 2: 組み込みツール・プラグインを 2.x のプラグイン形式でも配布する**
3. **PR 3: ワークフローの opencode アダプタを 2.x に対応させる**

PR 1 だけで「2.x 環境でエラーになり接続できない」は解消する。PR 1 の時点では、2.x 環境で組み込みツールは使えない（エージェントの説明には出るが呼べない）。

### 1.2 互換層（利用者決定）

2.x の API・イベント・履歴を、MDium が今使っている 1.x（`@opencode-ai/sdk/v2/client`）の形に変換する互換層を挟む。チャット画面と `useOpencodeChat` の既存ロジック（429 ストール監視、質問カード、Azure 自動続行、使用量記録、マスキング）は変えずに使う。

採らなかった案: 1.x・2.x の両方を MDium 独自の中立モデルに変換し画面を書き直す。きれいだが変更量と 1.x 側の回帰リスクが大きい。

### 1.3 1.x のサポート

残す。サーバのバージョンを接続時に判定して切り替える。

---

## 2. 実機で確認した 2.x の挙動（opencode 2.4.5）

作業用フォルダに `@opencode/cli-windows-x64@2.4.5` を展開し、XDG_* を作業用フォルダに向けて（グローバルの 1.x の設定・履歴に触れずに）起動して確認した。モデルは認証不要の `opencode/subq-savant-1.4-free`。

### 2.1 サーバと認証

- `opencode serve --hostname=127.0.0.1 --port=N` は 2.x でも使える
- `GET /api/info` → `{ version, pid, urls, ... }`（認証必須）
- 認証なし → `401 application/json`
- 旧パス `GET /session`（認証あり）→ `200 text/html`
- HTTP の応答本体は `{ "data": ... }` で包まれる（`@opencode/client` が外す）
- 1.x（1.18.32）も `OPENCODE_SERVER_PASSWORD` で Basic 認証を有効にできる（ユーザー名の既定は `opencode`、`OPENCODE_SERVER_USERNAME` で変更可）

### 2.2 1 ターンのイベント列（成功時）

```
session.execution.started
session.inbox.delivered
session.step.started        { assistantMessageID, agent, model:{id,providerID} }
session.reasoning.started/delta/ended
session.text.started        { assistantMessageID, ordinal }
session.text.delta          { assistantMessageID, ordinal, delta }   ← 0 回のこともある
session.text.ended          { assistantMessageID, ordinal, text }    ← 全文
session.tool.input.started  { id(callID), name }
session.tool.input.ended    { id, text(JSON 文字列) }
session.tool.called         { id, input }
session.tool.progress       { id, metadata }
session.tool.success        { id, content:[{type:"text",text}], metadata }
session.tool.failed         { id, error:{type,message} }
session.step.ended          { assistantMessageID, finish, tokens, cost }
session.usage.updated       { sessionID, tokens, cost }（セッション累計）
（ツール呼び出しがあれば step.started から繰り返し。step ごとに assistantMessageID が変わる）
session.execution.succeeded
```

- 1.x の `session.idle` は来ない。ターンの終わりは `session.execution.succeeded / failed / interrupted`
- 1 つの step（assistantMessageID）の中に text / reasoning / tool が複数並ぶ。text は `ordinal` で区別

### 2.3 中断・エラー

- `POST /api/session/:id/interrupt` → `{interrupted:true}`。イベントは `session.step.failed { error:{type:"aborted"} }` と `session.execution.interrupted { reason:"user" }`
- モデルが使えないなど → `session.execution.failed { error:{ type:"provider.no-route", message } }`
- エラーの形は `SessionStructuredError { type, message, status?, response?, retryAfterMs? }`。429 などは `session.retry.scheduled` のあと再試行される

### 2.4 質問（question ツール）

- モデルが `question` ツールを呼ぶと `form.created` が来る

```json
{ "form": { "id": "frm_…", "sessionID": "ses_…", "title": "Questions",
  "metadata": { "kind": "question", "tool": { "messageID": "…", "id": "call_…" } },
  "fields": [ { "key": "q0", "title": "<header>", "description": "<question>",
    "type": "string", "options": [ { "value": "Red", "label": "Red", "description": "…" } ],
    "custom": true } ] } }
```

- 複数選択は `type: "multiselect"`
- 回答は `POST /api/session/:sid/form/:fid/reply { answer: { q0: "Red" } }`（204）。複数選択は文字列配列
- 取り消しは `DELETE /api/session/:sid/form/:fid`

### 2.5 権限

- `permission.asked { id, sessionID, action, resources[], save[], source:{type:"tool", messageID, id} }`
- 返信は `POST /api/session/:sid/permission/:id/reply { decision: "once"|"always"|"reject" }`（204）
- 1.x 同様、MDium のチャットは現状権限要求に応答しない（PR 1 の範囲外。3 章）

### 2.6 送信・セッション・履歴

- 送信: `POST /api/session/:id/prompt { text, files?:[{ uri, name, source:{type:"inline"} }] }`。すぐに返る（1.x の `promptAsync` 相当）。画像は data URI をそのまま `uri` に入れられる
- エージェントは送信ごとではなくセッション単位: `POST /api/session/:id/agent { agent }`
- コマンド: `POST /api/session/:id/command { name, text }`
- 作成: `POST /api/session { title }` → `SessionInfo`
- 一覧: `GET /api/session` → `{ data: SessionInfo[], cursor }`
- 削除: `DELETE /api/session/:id`
- 履歴: `GET /api/message?sessionID=…`（クライアントでは `message.list`）→ `{ data: [...], cursor }`。要素は `type` で `user`（`text`）、`assistant`（`content[]` に text / reasoning / tool、`tokens`、`cost`、`model`）、`idle` など
- 履歴の tool 項目: `{ type:"tool", id, name, state:{ status, input, content[], metadata } }`
- エージェント一覧: `GET /api/agent` → `{ data: AgentInfo[] }`（`mode`、`hidden` あり）
- コマンド一覧: `GET /api/command` → `{ data: [{ name, description }] }`
- ファイル検索: `GET /api/fs/find?query=…` → `{ data: FileSystemEntry[] }`
- MCP: `experimental.mcp.add { server, config }`、`experimental.mcp.disconnect { server }`

### 2.7 `@opencode/client`

- Promise 版（`@opencode/client` の既定エクスポート）は実行時に外部パッケージを読み込まない。ブラウザ向けにバンドルして約 51KB（Effect は含まれない）
- `OpenCode.make({ baseUrl, fetch?, headers? })`
- エラーは `_tag` 付きの `Error` として投げる（例: `SessionNotFoundError`、`UnauthorizedError`）。通信失敗は `ClientError`（`reason: "Transport"`）
- 注意: Node の fetch では、イベント購読中に AbortSignal を発火してもストリームが止まらなかった。互換層で対策する（4.4）

---

## 3. 対象外（PR 1）

- 組み込みツール・プラグインの 2.x 形式（PR 2）
- ワークフローの opencode アダプタ（PR 3）
- チャットでの権限要求への応答（1.x でも未対応。2.x の既定権限で困る場面が出たら別途）
- 2.x 独自機能（フォーク、バックグラウンドのサブエージェント表示、inbox の steer/queue 選択など）
- opencode のインストール・更新の案内の変更

---

## 4. PR 1 の設計

### 4.1 構成

```
src/features/opencode-config/lib/opencode-v2/
  compat-client.ts      2.x の @opencode/client を 1.x の OpencodeClient の部分集合の形で包む
  event-translator.ts   2.x イベント → 1.x イベント（状態つき・純粋関数的に単体テスト可能）
  history.ts            2.x の履歴 → 1.x の { info, parts }[]
  abortable-fetch.ts    中断でストリームを確実に終わらせる fetch ラッパー
src/features/opencode-config/lib/opencode-server-protocol.ts
                        サーバの判定（1.x / 2.x）と認証ヘッダー
```

`useOpencodeChat.ts` の `_client` は「1.x クライアント」か「互換クライアント」のどちらかになる。型は MDium が使う部分だけを抜き出した `OpencodeClientLike`（1.x の `OpencodeClient` の該当メソッドの型を `Pick` したもの）にする。`getOpencodeClient()` の利用側（補完・MCP 同期・コミットメッセージ生成）は型の変更だけで済む。

### 4.2 サーバの起動・判定・認証

- 起動時にランダムなパスワード（32 バイト、base64url）を作り、`OPENCODE_SERVER_PASSWORD`・`OPENCODE_PASSWORD`・`OPENCODE_SERVER_USERNAME=opencode` を環境変数で渡す。1.x・2.x とも同じ扱いになり、1.x のサーバも認証なしでなくなる
- `spawn_background_process`（Rust）に省略可能な `env` 引数を足す。既存の呼び出しは変わらない
- パスワードはサーバのエントリ（`opencode-server-store`）にポート・PID と一緒に持つ。永続化はしない（アプリ終了時にサーバも止めるため）
- 判定: 起動待ちの間に `GET /api/info`（認証付き）を試し、JSON で `version` が取れれば 2.x、取れなければ `GET /session` が JSON なら 1.x
- 既存の生存確認（`/session` が `res.ok` なら起動済みとみなす）は、2.x では HTML の 200 でも通ってしまうので、判定関数に置き換える
- 「ポートが他のプロセスに使われているか」の確認も同じ判定関数を使う。HTML を返す無関係のプロセスがいる場合も「使用中」とみなして別のポートにする（今は 404 を返すプロセスを見落とす）
- 1.x のクライアントにも認証ヘッダーを渡す（`createOpencodeClient({ headers })`）

### 4.3 互換クライアント（compat-client.ts）

1.x の呼び出しの形（引数と `{ data, error, response }` の戻り値）を保つ。例外は `{ error }` に変換し、既存の `describeRequestError` で読める形（`{ name, data:{ message } }`）にする。

| 1.x の呼び出し（MDium が使うもの） | 2.x での実装 |
|---|---|
| `session.list()` | `session.list({ limit: 100, order: "desc" })` → `SessionInfo[]` を 1.x の `Session`（`id`、`title`、`time.created/updated`）に |
| `session.create({ title })` | `session.create({ title })` |
| `session.promptAsync({ sessionID, agent?, parts })` | エージェントが前回と違えば `session.switchAgent`、続けて `session.prompt({ text, files })`。text part は連結、file part は `{ uri: url, name: filename, source:{type:"inline"} }` |
| `session.abort({ sessionID })` | `session.interrupt({ sessionID })` |
| `session.command({ sessionID, command, arguments })` | `session.command({ sessionID, name, text })` |
| `session.messages({ sessionID })` | `message.list` を最後までページング → `history.ts` で変換 |
| `session.delete({ sessionID })` | `session.remove` |
| `app.agents()` | `agent.list()` → `{ name: id, description, mode, hidden }` |
| `command.list()` | `command.list()` → `data` |
| `find.files({ query, ... })` | `file.find({ query, type, limit })` → パス文字列の配列 |
| `event.subscribe(undefined, { signal })` | `event.subscribe` を `event-translator` に通した `{ stream }` |
| `question.reply({ requestID, answers })` | `session.form.reply`。`requestID` は form ID。answers[i] を `fields[i].key` に対応させ、`multiselect` は配列、それ以外は先頭要素（自由入力もそのまま） |
| `question.reject({ requestID })` | `session.form.cancel` |
| `mcp.add({ name, config })` | `experimental.mcp.add({ server: name, config })`（1.x の config の `enabled` は `disabled` に反転、`timeout` は数値なら `{ catalog, execution }` に） |
| `mcp.disconnect({ name })` | `experimental.mcp.disconnect({ server: name })` |

form の `sessionID` とフィールド定義は、`form.created` を受けたときに互換クライアント内の表に覚える（`question.reply` は requestID しか渡さないため）。

### 4.4 中断できる fetch（abortable-fetch.ts）

渡された fetch の応答本体を自前の `ReadableStream` で包み、AbortSignal が発火したら包んだストリームをエラーで終わらせ、元のストリームを cancel する。2.x のイベント購読は必ずこれを通す。1.x 側の挙動は変えない。

### 4.5 イベントの変換（event-translator.ts）

ストリームごとに 1 つの変換器を作る。状態として、step（assistantMessageID）ごとのモデル情報と、作りかけの part（text は `assistantMessageID + ordinal`、reasoning も同様、tool は callID）を持つ。

| 2.x イベント | 1.x イベント |
|---|---|
| `session.step.started` | （出さない。モデル情報を覚える） |
| `session.text.started` | `message.part.updated`（text、空文字） |
| `session.text.delta` | `message.part.updated`（text、ここまでの全文。1.x と同じく part は置き換え） |
| `session.text.ended` | `message.part.updated`（text、`text` の全文で確定） |
| `session.reasoning.*` | `message.part.updated`（reasoning） |
| `session.tool.input.started` | `message.part.updated`（tool、`tool: name`、`state.status: "pending"`、`input: {}`） |
| `session.tool.called` | 同上（`status: "running"`、`input`） |
| `session.tool.success` | 同上（`status: "completed"`、`output` は content の text を連結、`title` は metadata.title があれば） |
| `session.tool.failed` | 同上（`status: "error"`、`error: error.message`） |
| `session.step.ended` | `message.updated`（`info: { id: assistantMessageID, sessionID, role:"assistant", providerID, modelID, tokens, cost }`）。使用量の記録用 |
| `session.step.failed`（type が `aborted` 以外） | `session.error`（下記のエラー変換） |
| `session.execution.succeeded` | `session.idle` |
| `session.execution.interrupted` | `session.idle`（中断時は MDium 側で `aborted` が立っているので完了扱いにならない） |
| `session.execution.failed` | `session.error`、続けて `session.idle` |
| `form.created`（`metadata.kind === "question"`） | `question.asked { id: form.id, sessionID, questions }`。`questions[i] = { header: title, question: description, options: [{label, description}], multiple: type==="multiselect", custom }` |
| `form.created`（それ以外） | （出さない。PR 1 では扱わない） |
| `form.replied` / `form.cancelled` | `question.replied` / `question.rejected` |
| その他 | 出さない |

part の `sessionID`・`messageID` には 2.x の値をそのまま入れる。`question` ツールの tool part は 1.x と同じく出し、既存の「question ツールは質問カードにする」処理が働く。ただし 2.x では `form.created` が正規の経路なので、question ツールの tool part からの質問カード化と二重にならないことを確認する（既存処理は header+question で重複を除くので同じ質問は 1 枚になる見込み。実機で確かめる）。

エラー変換: `SessionStructuredError` → 1.x の `{ name, data }`。

| 2.x | 1.x の name | data |
|---|---|---|
| `status === 429` | `APIError` | `{ statusCode: 429, message }` |
| `status` あり | `APIError` | `{ statusCode, message }` |
| `type` が `provider.auth` で始まる | `ProviderAuthError` | `{ providerID: "?", message }` |
| `type === "aborted"` | `MessageAbortedError` | `{ message }` |
| その他 | `UnknownError` | `{ message: "<type>: <message>" }` |

`session.retry.scheduled` は 1.x に相当がないので出さないが、どのイベントでもストール監視のタイマーは戻る（既存の仕組み）。

### 4.6 履歴の変換（history.ts）

- `user` → `{ info:{ role:"user", id, sessionID }, parts:[{ type:"text", text }] }`
- `assistant` → `{ info:{ role:"assistant", id, sessionID, providerID, modelID, tokens, cost }, parts }`。content の text / reasoning / tool を 4.5 と同じ形の part にする
- `idle` やその他の種類は捨てる
- 既存の `doLoadSession` は連続する assistant を 1 つにまとめるので、step ごとに分かれた 2.x の assistant もそのまま表示がまとまる

### 4.7 呼び出し側の変更

- `useOpencodeChat.ts`: クライアントの生成をプロトコルで分岐する。`processSSEStream` 以降のロジックは変えない。診断ログ `[opencode][diag]` は残す
- `useCompletion.ts`・`McpServersSection.tsx`・`git-store.ts`: `getOpencodeClient()` の型変更に合わせるだけ
- `git-store.ts` のコミットメッセージ生成は `promptAsync` のあと `session.messages` をポーリングしている。互換クライアントの `messages` が 1.x の形を返すので動く

### 4.8 依存関係

- `@opencode/client` を exact 版（2.4.5）で追加する。型が `@opencode/schema` を参照し、npm が peer の `effect` も入れるが、バンドルには入らない（Promise 版は読み込まない）
- 静的 import にする（プロキシ環境での遅延読み込みの認証ダイアログを避ける既定方針）

### 4.9 テスト

- `event-translator`: 実機で記録したイベント列（成功、ツール、質問、権限、中断、エラー）を fixture にして、出力される 1.x イベントを検証
- `history`: 実機で記録した履歴を fixture にする
- `compat-client`: fetch を差し替えて、パス・本文・認証ヘッダー・戻り値の形・エラー変換を検証
- `abortable-fetch`: 中断で読み取りが終わること
- サーバ判定: `/api/info` が JSON / HTML / 401 / 接続不可の各場合
- 1.x 側の既存テストが通ること
- 実機: 作業用フォルダの 2.x サーバと、グローバルの 1.x の両方で AGENT CHAT の接続・送信・ツール・質問・中断・履歴・補完を確認（winuse）

---

## 5. PR 2・PR 3 の概要（詳細は各 PR の着手時に追記）

### PR 2: 組み込みツール・プラグイン

実機（2.4.5 と 1.18.32、作業用フォルダの設定ディレクトリ）で確かめたこと:

- 2.x は `tools/*.ts`（1.x 形式のツール）を読まない。警告も出さない
- 2.x は `<設定>/plugins/` の単一ファイルと、`package.json` の `main` を持つフォルダを読み込む。設定の `plugins` に書くパスはフォルダでなければならない
- 1.x は `plugins/mdium/` のようなフォルダを無視する（エラーなし）。同じ設定ディレクトリで両世代が共存できる
- 2.x のプラグインのツールは、既定では Code Mode（`execute`）の中からしか呼べない。`options.codemode: false` で 1.x と同じ直接のツールになる
- 2.x はエージェントの `agents/*.md` の `tools:` を権限（allow/deny）に読み替える（`bash` は `shell`）。commands/ と skills/ もそのまま読む
- 2.x は 1.x 形式の `opencode.json`（`plugin` や `tools` キー）があっても起動・再読み込みできる。ただし `plugin` 配列のプラグイン（superpowers など、1.x 形式）は 2.x では読まれない

実装:

- `~/.config/opencode/plugins/mdium/` に、`package.json`・`index.ts`（ローダー）・`plugin-shim.ts`・`tools/<各ツール>.ts` を置く
- `tools/` の各ファイルは 1.x 用と同じソースで、`@opencode-ai/plugin` の import だけを `../plugin-shim.ts` に書き換える。シムは `tool()` と、ツールが使う zod の一部（string/number/boolean/enum/array/object/union/optional/describe）を JSON Schema で作る `tool.schema` を提供する
- ローダーは `tools/` の各ファイルを読み、`ctx.tool.transform` で `codemode: false` の直接ツールとして登録する。1.x の `context.worktree` / `directory` には `ctx.location.directory`（MDium が開いたフォルダ）を渡す
- 接続時の `ensureBuiltinFiles` で、内容が違うファイルだけを書き直す（フォルダは MDium の所有）
- 組み込みプラグイン（superpowers・oh-my-opencode）は第三者の 1.x 形式パッケージで、MDium 側では変換できない。2.x では使えないことを既知の制限とする

### PR 3: ワークフローの opencode アダプタ

実機（2.4.5、作業用フォルダの設定ディレクトリ）で確かめたこと:

- アダプタの起動方法（`opencode serve`、`OPENCODE_CONFIG_CONTENT`、`OPENCODE_DISABLE_PROJECT_CONFIG`、`OPENCODE_SERVER_PASSWORD`）は 2.x でもそのまま使える。`listening on <url>` の行も出る
- 1.x 形式の設定（`agent` / `permission` / `bash`）は 2.x が `agents` / `permissions` のルール列 / `shell` に読み替える。`formatter: false` と `lsp: false` も残る。ルールは既定・全体・エージェントの順に並び、エージェントのルールが最後に来る
- セッションは作成時にフォルダ（`location`）へ結び付く。要求ごとの `directory` はない
- イベントの最初は `server.connected` で、`@opencode/client` の購読もそれを渡す（アダプタは最初のイベントでプロンプトを送る）
- 権限要求 `permission.asked` は `action` / `resources` / 一部 `metadata` / `source.id`（ツール呼び出し ID）を持つ。返信は `POST /api/session/{sessionID}/permission/{requestID}/reply {decision}`
  - shell: `resources` はコマンドを分割したもので、全文がない → ツール呼び出しの入力（`session.tool.called` の `input.command`）から取る
  - read: パスはツールに渡したまま（セッションのフォルダ基準の相対）
  - write / edit: どちらも `edit`。`metadata.files[].file`
  - external_directory: `C:/Windows/*` のようなグロブ → 末尾の `/*` を外す
  - glob / grep: `resources` はパターン、`metadata.root` が対象フォルダ（1.x の `path`）、grep は `include`
- サブエージェントのセッションは `session.created` の `parentID` で分かる

実装:

- アダプタは `opencode --version` で世代を決め、2.x なら `opencode-v2-client.ts`（アダプタのクライアント面を 2.x で実装）を使う。健全性確認は `/api/info`
- イベントは PR 1 の変換に加えて、ステップ開始時の `message.updated`、テキストの `delta`、`session.created`（親子）、1.18 形の `permission.asked` を出す
- 画像は `file://` を読んでデータ URI で送る。エージェントとモデルはセッションごとに切り替える

---

## 6. リスク

| リスク | 対策 |
|---|---|
| 2.x の API が小版でも変わる（実際に deprecated の印が多い） | `@opencode/client` を exact 版で固定。接続時に `/api/info` の版をログに出す。互換層の単体テストを fixture ベースにして、版を上げるときに記録し直せるようにする |
| 1.x に認証を付けたことによる回帰 | 1.x の全呼び出し（補完・MCP 同期・コミットメッセージ・SSE）に認証ヘッダーが付くことをテストし、1.x 実機で確認 |
| ストリーミング表示の体感差（2.x は text.ended まで delta が来ないこともある） | 最終的な全文は text.ended で必ず揃う。表示の途中経過のみの差 |
| 2.x で question ツールの tool part と form.created による質問カードが二重になる | 実機で確認し、必要なら変換側で question ツールの tool part を出さない |

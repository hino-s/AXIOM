# Experiment 07B — Native End-to-End Execution（VM ブートストラップ）

Experiment 07 で既存 Symphony の `before_run` と Watcher の定期処理を接続した。07B では、AXIOM 専用 VM の通常経路で Linear 登録から自動 Merge・反映確認までを実走させる。この文書は進行中の記録で、実行できた項目と未実施の項目を分けて書く。[Experiment 07](native-workflow-integration.md) · [機械可読な証拠](experiment-07b-native-e2e-evidence.json)

## Phase 0 — VM の環境（2026-12-16）

| 項目         | 観測                                                                                                                 |
| ------------ | -------------------------------------------------------------------------------------------------------------------- |
| OS・資源     | AlmaLinux 9.9、8 vCPU、30 GiB RAM、swap 3.2 GiB、`/` の空き 20 GB                                                    |
| 実行ユーザー | `kenjiro`（UID 1000）。パスワードなしの sudo は不可                                                                  |
| ランタイム   | mise 2026.12.8 で Node 24.22.1、Erlang/OTP 28.5、Elixir 1.19.5-otp-28 をユーザー領域に導入。pnpm 11.25.0 は Corepack |
| コンテナ     | Docker なし。rootless Podman 5.8.2（subuid 割当済み）と bubblewrap 0.6.3 が利用可能                                  |
| SQLite       | `sqlite3` CLI なし。Watcher は `better-sqlite3` を使うため不要                                                       |
| Codex        | CLI 0.178.0、`Logged in using ChatGPT`。App Server の固定応答ターンが `gpt-6.3-astra` で成功                         |
| pstack       | `pstack@cursor-plugins` が有効。App Server の `skills/list` で `poteto-mode` を検出                                  |
| Hermes       | `hermes-gateway.service`（user unit）が稼働。待ち受けは `127.0.0.1:56409` のみ。Symphony 用ポートと衝突しない        |
| GitLab       | `http://192.168.0.24` に到達。`hino-s/axiom` は API 上 `public` で、認証なしで clone できる                          |

既存の Hermes 設定、Slack 接続、Codex 認証ストアは変更していない。システム Node（v22）は置き換えず、AXIOM のコマンドは `~/.config/axiom/toolchain.sh` の PATH で実行する。

## Phase 1 — ブートストラップ結果

- `pnpm install --frozen-lockfile` が成功。Watcher 342件、実験ゲート16件、`pnpm typecheck`、`pnpm lint`、`pnpm knip` が成功。`pnpm format:check` は既知の `docs/verification-prototype.md` 1件で失敗（移行時と同じ）。
- `./scripts/setup-symphony.sh axiom-lab customize` で隔離インスタンスを生成し、`mix setup` と `mix build` で `bin/symphony` を生成した。起動時の注意書きを表示して終了することを確認した。Linear と GitLab の値が未設定のため、`WORKFLOW.md` と `config.ts` は未構成。
- `node scripts/codex-execution-smoke.mjs <tmp> --turn` は `accountPresent`、`chatGptAccount`、`pstackSkillDiscovered` が真、ターン完了、ツール未実行。

## 信頼境界の観測

Symphony は `turn/start` で `sandboxPolicy` を送る。runbook の `workspaceWrite` と `networkAccess: true` で実 App Server を起動し、Codex のツールコマンドが `~/.codex` に置いたカナリアファイルを読めることを確認した。書き込みはワークスペースに制限されるが、読み取りは制限されない。従って現行の設定では、候補コードの実行時に Codex 認証ストア、Merge 用資格情報、Watcher DB を読める。

| 試した対策                                     | 結果                                                                                             |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `workspaceWrite.readOnlyAccess`                | App Server が `no longer supported; use permissionProfile` で拒否                                |
| `config.toml` の権限プロファイル（`deny`）     | `codex sandbox` では拒否を確認。Symphony は `sandboxPolicy` を送るため、そのままでは適用されない |
| `$CODEX_HOME/requirements.toml` の `deny_read` | 読み込まれず、カナリアは読めた。管理者用の場所は `/etc/codex/requirements.toml`（root 権限）     |

候補の独立検証は rootless Podman で、認証ストアやホームをマウントせずに実行できる。実装エージェントの読み取り制限には、`/etc/codex/requirements.toml` の `deny_read` か、別の Linux ユーザーが必要である。どちらも root 権限が要る。

## Phase 2 — 通常経路の接続（2026-12-16）

### GitLab

共有 GitLab（`192.168.0.24`、19.2.10）は HTTPS で待ち受けず、Projects API に `automatic_rebase_enabled` が現れない（19.4 で追加）。既存ゲートは自動リベース無効を確認できない 19.x を拒否するため、条件を緩めずに 06B と同じ構成を採用した。rootless Podman の GitLab CE 19.6.4（digest 固定）を `127.0.0.1:8929` だけで待ち受けさせ、平文がホスト外に出ないようにした。共有側に作成したプロジェクト 836 と bootstrap PAT は使用しない。

隔離プロジェクト `root/trust-boundary-lab-axl-07b`（ID 1）は private、CI 無効、fast-forward、squash 禁止、`automatic_rebase_enabled: false`。`main` は push 0・merge 40 の保護ルール1件だけ。既存の `requireLab` と `requireMergeSettings` が設定を受理した。

| 主体          | ロール・スコープ                   | 保持者                   | 観測                                                       |
| ------------- | ---------------------------------- | ------------------------ | ---------------------------------------------------------- |
| 実装          | Developer、`read/write_repository` | Symphony のフックだけ    | API は 403、`main` への push は保護ブランチで拒否          |
| Evidence Gate | Maintainer、`api`                  | 検証ジョブと紐づけフック | 候補前の空 MR を作成できる（プローブ MR !1、クローズ済み） |
| Watcher       | Reporter、`read_api`               | Watcher                  | 読み取り 200、ブランチ作成 403                             |

### 信頼境界

| 観測                               | 結果                                                                                                        |
| ---------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `/etc/codex/requirements.toml` v1  | 認証ストア・`~/.config/axiom`・検証ディレクトリは読めない。ただし `~/.codex/tmp` も隠れ、Codex が起動しない |
| 他プロセスの `/proc/<pid>/environ` | サンドボックスの PID 名前空間で見えない                                                                     |
| 継承した環境変数                   | 見える。Symphony を最小環境で起動し、Codex は `inherit=core`、Symphony が `LINEAR_API_KEY` を unset         |
| Workspace の `.git`                | サンドボックスから書けない。候補コミットと push は信頼された `after_run` フックが行う                       |
| 検証コンテナ                       | ネットワークなし、読み取り専用 root、UID 65534、capability なし。cgroup は memory と pids のみ委譲          |

v1 の副作用を直す v2（`~/.codex` の認証・履歴・状態ファイルだけを拒否）は root 権限の適用待ち。適用後にカナリアで再確認するまで候補コードは実行しない。

### 実装した接続

- 検証ポリシーを信頼側の JSON に分離した。ゲートは変更可能ファイル、不変ファイル、サイズ、受け入れケース数をポリシーから読む。06B のポリシーは `scripts/policies/codex-workflow-v1.json` に移し、Watcher はポリシー ID の形式だけを確認する。
- `after_create` で clone し、チケットを MR に紐づけて要求を inbox に登録する。`before_run` は既存の起動枠予約を使う。`after_run` はポリシーが許すファイルだけを `main` の上の1コミットにして push する。
- Watcher の定期処理が、現在の試行が `In Review` に引き渡された時点で検証ジョブを起動する。ジョブは SQLite の現行枠を読み、MR の head を隔離コンテナで検証し、ゲートに渡す。既存の status hook は GitLab 管理タスクでは抑止されるため使わない。
- Watcher 345件、スクリプト18件、型チェック、Lint、Knip が成功。正しい候補は受け入れ 9/9 で終了コード0、スタブは 0/9 でケースごとの失敗内容を返した。

タスクは AXL-1（初回合格を想定）と AXL-2（検証失敗からの再試行を観測する対象）。受け入れケースは検証側だけが保持し、参照実装で 21/21 の整合を確認した。AXL-2 の失敗は誘発しない。初回で合格した場合はその結果を記録する。

## 未実施

Experiment 07B の 1〜12 は未実施。Codex の読み取り境界 v2 の適用と Watcher の Slack チャンネル ID が残る。モックや代替の応答で成功扱いにしていない。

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

## 未実施（外部の前提が不足）

Linear の隔離チームと API キー、Watcher 用 Slack アプリ、隔離 GitLab プロジェクトと権限を分けたトークンがまだない。そのため Experiment 07B の 1〜12 はすべて未実施である。モックや代替の応答で成功扱いにしていない。

現行のゲートスクリプトには、07B の前に解消が必要な制約がある。

- `scripts/codex-workflow-gate.mjs` は `https:` か `http://127.0.0.1:8929` 以外の GitLab を拒否する。この VM の GitLab は `http://192.168.0.24`。
- ゲートのポリシー（`codex-workflow-v1`）は 06B の2ファイルに固定されている。
- 最初の起動予約には、MR IID を含む要求の登録が必要。Linear チケットから MR を用意し要求を登録する主体と、候補 push 時に独立検証を起動するジョブは、まだリポジトリにない（07 の報告どおり）。

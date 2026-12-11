# Experiment 06B — 認証済み Codex の統合

Local PC の通常 Windows ユーザーで既存の ChatGPT 認証を再利用した。実装ターンは VS Code 拡張に同梱された Codex CLI 0.176.0-alpha.10 の App Server で実行した。従来の `WORKFLOW.md` が指定する `gpt-5.5` はこのアカウントで `modelNotFound` になったため、App Server のモデル一覧で既定だった `gpt-6.2-sol` を今回の試行に指定した。Production VM のモデル設定は変更していない。

## どの実行環境で認証が使えたか

| 実行環境                         | 確認した結果                                                                                                                                                                 |
| -------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Windows のツール用サンドボックス | トークンのユーザーは `CodexSandboxOffline`。プロファイルパスが同じでも Nodist の Codex 0.98.0 は未ログイン                                                                   |
| Windows の通常ユーザー           | `hino-s`、`CODEX_HOME` 未設定、既定は `C:\Users\hino-s\.codex`。Nodist 版と VS Code 拡張版の両方が `Logged in using ChatGPT`。拡張版の App Server が固定応答の実ターンを完了 |
| WSL Ubuntu                       | 既定ユーザーは `hino-s`、ホームは `/home/hino-s`、`CODEX_HOME` 未設定。検出した `codex` は Windows Nodist のパスで、WSL の既定ホームにファイル認証ストアは見つからなかった   |
| Docker                           | Windows Docker Desktop の Linux Engine には接続できなかった。独立検証には WSL に専用 Docker デーモンを立て、候補を UID 65534 で実行した。認証ホームをマウントしなかった      |
| 稼働 VM                          | 接続先を示す設定が確認できなかった。稼働アカウントの認証・ポリシー・Symphony 経由のターンは未確認                                                                            |

既存 Orchestrator はローカル Symphony に実行環境を継承する。Symphony がローカルで起動する App Server はその実行アカウントの `CODEX_HOME` または既定のホームを使う。SSH worker の場合は Symphony がリモートのログインシェルで起動するため、リモートの実行アカウントで確認する。[Orchestrator runner](../watcher/src/symphonies/runner.ts) · [App Server launch](../symphony_template/elixir/lib/symphony_elixir/codex/app_server.ex) · [Codex 認証](https://learn.chatgpt.com/docs/auth)

## 実タスクと独立検証

実リポジトリの `readWorkflow` で、設定ファイルが存在しない場合に POSIX 形式ではサービス名が表示され、Windows 形式では `service` になることを再現した。課題は、どちらのパスでもサービス名を表示し、従来の診断形式を保つこと。実装方法は指定しなかった。

実験用 Git リポジトリへ実装とテストを切り出した。Codex は両方のファイルを直接編集してコマンドを実行し、制御側が差分を候補コミットにした。候補の実行・検証に使う Windows MXC プロファイルでは、実際に存在する Codex 認証ファイルを開けないことを内容を読まずに確認した。公開 pstack ファイルは認証ホームから切り離した場所に置いた。独立した Linux 検証ではロックファイルのハッシュで確認した YAML 依存と対象コミットの Git blob のみをマウントし、2つの観測結果を検証側で比較した。

pstack 0.15.51 は公式 `cursor/plugins` から Windows の通常ユーザー環境に導入した。初回は明示的なスキル指定があっても利用を裏付けるイベントが得られなかった。次の試行では、明示的な `poteto-mode` 入力に加え、公開プレイブックを読んだ成功コマンドと、モデルが返した適用原則名を観測した。導入効果の比較には使っていない。[公式 pstack の上流リビジョン](https://github.com/cursor/plugins/tree/8b41f6814e682e6c9614ab8537724a0dc72bdc3a/pstack)

## GitLab と Watcher の実測

独立検証は基準コミット `60cfc6e143f0fb10a3a37b5cbe2c86970cb0d6d7` の Windows パスケースを不合格にし、候補 `85c40e61f7f0755be217dc31549db19274250163` の2ケースを合格とした。隔離 GitLab CE 19.4.12 のプロジェクト 1、MR !1 で、Developer による `main` への push は拒否された。検証済みの証拠を別の head に付け替えたプローブは `stale` で拒否された。正しい候補だけが承認操作なしに fast-forward Merge され、読み取り専用 Watcher の SQLite イベント 5 と GitLab の `main` が同じ SHA を確認した。

ゲートは GitLab から対象の2ファイルを読み戻し、コミットの親、両方の blob の SHA-256、許可したツリー構成、変更不可のファイルを照合する。検証ホストが用意した受け入れケースは候補ブランチに存在しない。実装ターンの実行アカウントに GitLab の Merge 用資格情報を渡さなかった。[独立検証スクリプト](../scripts/codex-workflow-verification.mjs) · [GitLab ゲート](../scripts/codex-workflow-gate.mjs)

pstack の利用を確認できた実装ターンは42.5秒、Codex 報告で180,082トークン（キャッシュ入力158,208を含む）。試行中の個別承認と候補ソースへの手修正は0回。基準の不具合は自然発生で、候補に故障を注入していない。独立検証に失敗した候補を自動で再配信する経路は今回の試行では発生しなかった。

今回の接続は Local PC の実 App Server から隔離 GitLab と Watcher まで。タスク投入と候補の登録は実験用の制御側が行った。稼働 VM の Orchestrator からの起動、隔離 Linear からの取り込み、失敗時の再配信は実地検証が残る。

Linux の基準検証は Watcher 340件、実験16件、型チェック、Lint、Knip が成功した。候補を適用した隔離コピーでは Watcher 342件、型チェック、Lint が成功した。Merge 後にゲートを再実行した試験では、確定済みの証拠は上書きされなかった。

## 稼働 VM での手順

VM のターミナルを開き、**実際に Symphony を起動するユーザー**で実行する。既存の VM 手順で用意したチェックアウトへ移動し、最初に CLI の解決先と認証状態を確認する。ホスト側の Windows 認証ストアをコピーする必要はない。

```sh
cd ~/orchestrators
id -un
command -v codex
codex --version
printf 'CODEX_HOME=%s\n' "${CODEX_HOME:-$HOME/.codex}"
codex login status
```

未ログインの場合だけ、その **VM の同じユーザーのシェル**で `codex login --device-auth` を実行し、表示された認証フローをブラウザで完了する。続けて同じシェルで `codex login status` を再実行する。既に認証済みの Windows ユーザーにはこの操作は不要。

```sh
lab_workspace=$(mktemp -d)
node scripts/codex-execution-smoke.mjs "$lab_workspace" --turn
codex plugin marketplace add cursor/plugins
codex plugin add pstack@cursor-plugins
node scripts/codex-execution-smoke.mjs "$lab_workspace" --turn
```

本番インスタンスが使うモデルを調べるときは `--turn` の後にそのモデル ID を指定する。固定応答ターンが通った後は、既存の本番プロジェクトと異なる Linear プロジェクト、Symphony ポート、Workspace、GitLab の private 実験プロジェクトを用意する。実験用 `WORKFLOW.md` には既存の `codex app-server`、稼働アカウントが利用できる同一モデル、`approval_policy: never` を指定する。候補コードを実行するシェルの読み取り境界は、既存 Symphony が送る sandbox 設定を含めて対象 VM で確認する。実験用の起動設定で既存の `pnpm start:symphonies` 経路を使う。[VM セットアップ](vm-setup-runbook.md) · [ワークフロー設定](workflows.md)

検証ホストでは `node scripts/codex-workflow-verification.mjs REPOSITORY SHA TRUSTED_YAML_DIRECTORY` を実行する。今回使った YAML はロック済みの 2.9.0。実験用ゲートは、この結果と GitLab の対象コミット・親・ファイルのバイト列を照合する。Merge 用資格情報はゲートプロセスに標準入力で供給し、Watcher には別の読み取り用資格情報を使う。既存の production Automation や保護設定を変更する必要はない。

今回の候補と基準の Git オブジェクトは Local PC の `data/codex-06b/real-candidate-pstack.bundle` に保存した。`git clone data/codex-06b/real-candidate-pstack.bundle /path/to/isolated-copy` で検証対象を復元できる。

専用 GitLab プロジェクトは `trust-boundary-lab-*`、private、CI 無効、fast-forward、`main` への直接 push 不可、Maintainer のみ Merge 可とする。Verifier の管理する入力から `node scripts/codex-workflow-gate.mjs` を起動し、`instance`、`projectId`、`iid`、`base`、`report`、Watcher が読む `inbox`、Verifier の `token` を JSON として標準入力で渡す。`report` は独立検証スクリプトの出力を使う。認証値を含む入力はログや証拠に書かない。既存 Watcher が稼働する実験用 DB に照合させ、`merge-confirmed` の SHA を GitLab の `main` と比較する。[機械可読な証拠](codex-production-like-integration-evidence.json)

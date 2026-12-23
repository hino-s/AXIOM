# 現在の作業状態（引き継ぎ）

新しいセッションは、次の順で作業を再開する。この文書の記述は索引であり、完了の判断は書かれた証拠（コミット、journal のイベント、証拠ファイル）で確かめる。

1. [ミッションと行動規範](mission.md) を読む。
2. `node scripts/axiom-status.mjs` で実際の状態を確かめる（サービス、Symphony の実行中タスク、境界ゲート、journal 不変条件、指標）。「問題」が出たら、それを先に片付ける。
3. 下の「次の作業」の先頭から再開する。
4. 節目ごと（コミット、実験の開始と終了、レビュー結果）にこの文書を更新し、MR で main に入れる。

Hermes の運用メモ（`~/.config/axiom/worklog/`）と skill（`axiom-platform-ops`）は補助であり、正本はこの文書とリポジトリである。

## 環境（2026-12-22 時点）

| 対象               | 場所                                                                                                                                                                            |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| リポジトリ         | `~/axiom`（共有 GitLab `http://192.168.0.24/hino-s/axiom`、main は MR 経由のみ）                                                                                                |
| lab GitLab         | `http://127.0.0.1:8929`、project 1（main は保護、マージは Evidence Gate のみ）                                                                                                  |
| Linear             | チーム AXL、lab プロジェクト。実行対象は `axiom:run` 付きのチケットだけ                                                                                                         |
| サービス           | user unit `axiom-watcher`、`axiom-symphonies`、`axiom-gitlab`、`axiom-boundary-gate.timer`（Watcher と Symphony は自動起動しない。VM 再起動後は Watcher → Symphony の順に起動） |
| 設定・秘密情報     | `~/.config/axiom/`（`lab.env`、`secrets/*.token`、`policies/`、`evidence/`）。候補コードからは読めない                                                                          |
| 共有 GitLab の操作 | `node ~/.config/axiom/shared-gl.mjs`（トークンはファイルから読む）                                                                                                              |
| 公開先             | OKD（`ssh -i ~/.ssh/id_ed25519_okd kenjiro@192.168.200.162`、namespace `hino-s-apps` のみ使用。既存アプリ `agenba` などには触らない）                                           |

## 完了した作業

- Experiment 07B（12項目）と Experiment 08（5故障）を完了し、共有 GitLab main に統合した（MR !2、merge commit `b963728`）。
- 2026-12-22: ミッション・行動規範・完了判定（[mission.md](mission.md)）、信頼境界の実装一覧（[trust-model.md](trust-model.md)）、[ロードマップ](roadmap.md)、[設計判断](decisions.md)、この引き継ぎ文書を追加した。指標の算出（`scripts/metrics/journal-metrics.mjs`）と状態確認（`scripts/axiom-status.mjs`）を追加した。

## 確認した事実（2026-12-22）

- 指標（全期間、2026-12-23 08:50 JST・journal id ≤ 500 時点、`journal-metrics.mjs`）: GitLab 管理タスク 20、confirmed マージ 16、うち自律完了 13（自律完了率 0.65）。自律から除いた3件は、手動で起動枠を解放した AXL-2・AXL-3（07B の電源断復旧）と、再起動後に Hermes がサービスを起動した AXL-30。なお AXL-19 は境界ゲートが未証明のままマージされた実行で、指標の定義上は自律完了に入るが、mission の完了判定は満たさない。検証失敗からの自律復旧は 1件中1件（AXL-15）。AXL-2・AXL-32 の不合格は誤判定（`falseVerdictTasks`、AXL-2 は検証器の不具合、AXL-32 は受け入れテストの過剰適合）として集計から除いた。起動枠の解放は自動 3（AXL-26/28/30）・手動 3（AXL-2/3）。リトライ 3、リードタイム中央値 6.3 分・p90 39.7 分、ゲートが観測したマージのうち合格判定のない head は 0 件。記録した人間の介入 6 件（待ち時間は未記録）、運用エージェントの操作 3 件。マージに達していないのは AXL-1（07B で引き継ぎが消えて Canceled）と AXL-18・24・25（Experiment 08 で隔離）の4件。Experiment 09 の AXL-31〜33 は3件とも自律マージ（[記録](experiment-09-real-project.md#指標experiment-09-の範囲)）。
- 運用通知は実環境で発火している（journal の `ops_alert` は Slack が受け付けた後に記録される）: `merged`、`verification-failed`、`verification-not-concluding`、`stalled`、`launch-slot-recovered`、`host-restarted`。境界ゲート失敗の通知は、ゲートが失敗していないため未発火。
- AXL-6〜11（Slack 通知の改善要求）は Backlog で `axiom:run` がなく、実行されない。AXL-12 は初回合格でマージ済み（自律リトライの証拠にはしていない）。否定対照 AXL-16/17 は Todo のままで、ディスパッチされていない。

## 次の作業

Experiment 10 は Prototype 4 まで合格（[記録](experiment-10-self-improvement.md#prototype-4-最初の自己改善チケット-axl-342026-12-23合格)）。Symphony は2インスタンス: `axiom-lab`（ポート 4105、lab project 1、`axiom:run`）と `axiom-self`（4106、lab project 2 `root/trust-boundary-lab-axiom`、`axiom:run`＋`axiom:self`）。結び付けは `~/.config/axiom/services/<instance>.env`（`lab.env` の `AXIOM_GITLAB_SERVICES_DIR`）。自己改善チケットの準備は `~/.config/axiom/experiments/10/prepare-self.mjs`（Linear のプロジェクト `c50ba1512fa5` に入れないとディスパッチされない）。lab のマージを本番に入れるのは、独立レビュー（候補は実行しない）→ `experiments/10/sandbox-suite.sh` → 検証済み lab SHA 自体の MR、の順。開発は `~/axiom-dev`（独自の `node_modules`。本番にリンクしない）。

ダッシュボードは VM から配信している: http://192.168.200.48:8090/（user unit `axiom-dashboard-vm.service`。いまは暫定コピー `~/.config/axiom/experiments/11/serve-vm.mjs` で動いており、リポジトリの `scripts/dashboard/serve-vm.mjs` に切り替える予定。描画は `axiom-dashboard-vm-render.timer` が30秒ごと。いまは `~/.config/axiom/experiments/11/` の暫定版で、v2 のページを含む検証済みマージができたら `scripts/dashboard/render-vm.mjs` に切り替える。[Experiment 11](experiment-11-dashboard-vm.md)）。OKD での公開は終了した。候補コードはすべて隔離環境（`scripts/dashboard/sandbox.mjs` または `experiments/10/sandbox-suite.sh`）で実行する。

1. ダッシュボード v2 の画面を AXIOM のチケットで作る（lab project 1、`dashboard/v2/`。[Experiment 11 の次の作業](experiment-11-dashboard-vm.md#次の作業)）。
1. 2件目以降の自己改善チケット（検証不合格からの自律復旧、同一プロジェクト内の並行実行）。自己改善のポリシーは保護側の Watcher テスト全件を回帰テストとして検証器が実行し、ゲートは回帰の合格を要求する（[記録](experiment-10-self-improvement.md#保護された回帰テスト2026-12-23)）。
1. 境界ゲートの WORKFLOW 順序への依存をなくす。project 1・2 の project access token は 2027-01-15 に失効（更新は運用者に確認）。

## 未解決の課題

[ロードマップの未解決の課題](roadmap.md#未解決の課題) を参照。

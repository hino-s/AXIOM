# AXIOM trust model

The implementation worker edits its own issue workspace and submits a candidate. The verifier runs protected tests with restricted access to dependencies, secrets, the network, and host files. Candidate code must have no write access to the verifier, evidence inbox or Watcher database. The trusted merge process holds its own GitLab credential. The Watcher uses a separate read-only GitLab token.

Verification evidence binds the project, merge request, candidate SHA, base SHA, and policy. Managed work also binds the task generation and attempt. The gate checks the current head and base before merge and rejects stale evidence. The Watcher reconciles the result with GitLab and persists it in SQLite. A lost response leaves the merge outcome unresolved until the observation succeeds or the bounded read budget is exhausted.

The native integration reserves a launch slot before Codex starts. A later launch needs a current failure receipt and a durable retry reservation. Failed verification can use the existing Linear Workpad for reproduction evidence. Retries remain within the task's generation and budget.

Linear state drives scheduling and display. The Watcher derives merge confirmation from its local journal and GitLab observations. Managed tasks suppress completion callbacks based only on a Linear transition. Runtime verification after deployment exists for the Experiment 09 dashboard (`scripts/dashboard/deploy-okd.mjs`: only confirmed verified merges, the served image digest and `/healthz` SHA are checked, failures restore the previous image). Candidate-authored code, merged or not, never runs on the host outside the verifier's isolation: post-verification steps that execute it (deployment canary, re-verification, reference checks before filing a ticket) use the same rootless, network-less, read-only container (`scripts/dashboard/sandbox.mjs`), whose mount preparation refuses symlinks and special files. Residual risk: protected acceptance tests import candidate modules into the same process, so a candidate could in principle tamper with mutable properties of built-in modules (for example `node:assert`) at import time and skew the verdict; this applies to every ticket and is not yet mitigated.

[GitLab trust-boundary experiment](gitlab-trust-boundary.md) · [Persistent reconciliation](gitlab-reconciliation.md) · [Native retry integration](native-workflow-integration.md)

## 実装エージェントに与えないもの（2026-12-22 時点の実装）

候補コードを書くエージェント（Codex App Server と、その中で実行されるコマンド）には、次への無制限なアクセスを与えない。実装エージェントが自分の成果物を合格させるために検証機構を変更できる構造にしない。

| 守る対象                                                   | 仕組み                                                                                                                                                                                                                         | 検査                                                                                  |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------- |
| 認証情報（Codex 認証ストア、GitLab/Linear/Slack トークン） | Codex の allowlist 型 permission profile `axiom-candidate`（`~/.config/axiom` と `~/.codex` の状態を含まない）、`/etc/codex/requirements.toml` の `deny_read`、`shell_environment_policy.inherit=core`（`AXIOM_*` を渡さない） | 境界ゲートの sandbox probe と App Server probe（カナリアを読めないこと）              |
| マージ用トークン                                           | `gitlab-merge.token` は信頼された側だけが読む（Evidence Gate と、after_create フックの `scripts/gitlab-bind-task.mjs`）。実装側は push 用の implementer トークン（API 読み取り権限なし）だけを使い、Codex には渡らない         | 常設の検査はない。implementer トークンの 403 は Experiment 08（AXL-25）で一度実測した |
| 保護された受け入れテストと検証ポリシー                     | `~/.config/axiom/policies/`（候補から読めない）。検証は rootless Podman の隔離環境で実行                                                                                                                                       | 境界ゲート、検証ジョブの証拠                                                          |
| journal と検証証拠                                         | `data/watcher/watcher.db`、`~/.config/axiom/evidence/` は profile の外。journal はアプリの規約で追記のみ（`slack_thread_ts` の更新を除く）。DB 側の強制はない                                                                  | `check-journal-invariants.ts`（内容の整合の検査で、書き込みの到達不能性は検査しない） |
| 保護ブランチ                                               | lab GitLab の main は push 不可（No one）、マージは Maintainer のみ（Gate の bot、および運用者の管理者トークン）。自動のマージは Gate の SHA 指定マージだけ                                                                    | 検証済み SHA = マージされた SHA の照合（ゲートが観測したマージに限る）                |
| ワークスペースからの設定注入                               | チケットのワークスペースは untrusted な Codex プロジェクトとして事前登録。`.codex`/`.agents` があれば起動を拒否                                                                                                                | `workspace-trust.mjs check`、App Server probe                                         |

境界ゲート（`scripts/codex-boundary/gate.mjs`）は、これらの入力の指紋と probe 結果を記録し、記録と現在の入力が一致しなければ Symphony を起動させない。毎時の timer（`--if-changed`）は指紋の一致を確かめ、指紋が変わったか前回が失敗だったときだけ probe をやり直す。失敗すると Symphony を止めて Slack に通知する。

**変更の手続き**: 信頼境界の変更、権限の拡大、認証操作は例外的な人間介入事項とする。AXIOM 自身の改善（Experiment 10）でも、実装エージェントが境界ゲート・検証ポリシー・受け入れテスト・自身の権限を変更できるようにはしない。境界に関わる変更は、Hermes が回帰テストと独立レビューを経て行い、root 権限が必要なものは運用者に依頼する。

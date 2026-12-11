# Experiment 06 — Codex 実行環境

後続の Experiment 06B では、通常の Windows ユーザーで既存の ChatGPT 認証を再利用できた。[Experiment 06B](codex-production-like-integration.md)

本番の実行経路は、Orchestrator が起動する既存 Symphony から、サービスアカウントで認証済みの Codex App Server を起動する構成とする。Codex はチケットの Workspace を直接編集し、コマンド、テスト、デバッグ、複数ファイルの変更を通常のツールで行う。Experiment 05 の Qwen、llama.cpp、GGUF、モデル切り替え、応答からの候補回収は再現用の実験資産として残る。[Experiment 05](autonomous-development-loop.md)

## 認証と検証の境界

Orchestrator のランナーは実行環境を Symphony に継承し、対象チームの Linear キーを渡す。Symphony は `WORKFLOW.md` の `codex.command` をチケットの Workspace で起動する。SSH ワーカーでは、同じコマンドをリモートのアカウントで起動する。Codex の認証はその実行アカウントで用意できるため、ランナーへの資格情報フィールドや認証ブローカーの追加は不要だった。[Orchestrator ランナー](../watcher/src/symphonies/runner.ts) · [Symphony App Server 起動](../symphony_template/elixir/lib/symphony_elixir/codex/app_server.ex) · [Codex 認証の公式仕様](https://learn.chatgpt.com/docs/auth)

実行アカウントで `codex login status` を確認し、利用可能なモデルは実際のターンで確認する。Codex の資格情報ストアは Workspace の外に置く。Merge 用資格情報は信頼された Merge プロセスにだけ渡す。独立検証の候補ビルド・実行には、必要なソースまたはバイナリだけを渡す。Codex のホーム、実行環境、Evidence の保存先、Merge や本番の資格情報をマウントしたり継承したりしない。Experiment 05 の実行コンテナでこの分離を確認済みであり、今回の認証済みワーカーとの実地確認は保留した。[セットアップ](../SETUP.md) · [既存の独立検証](../scripts/autonomous-loop/verify.py)

既存 `WORKFLOW.md` の `workspace-write` は書き込み範囲を制限する。候補バイナリをワーカーのシェルから直接起動した場合の読み取り分離には追加の実証が要る。候補アプリケーションの実行には資格情報を持ち込まない隔離環境を使う。認証済み App Server の子プロセスに対する読み取り制限は、現行 Symphony が指定する sandbox ポリシーも含めて確認する。[Codex の権限プロファイル](https://learn.chatgpt.com/docs/permissions)

## 実行結果

| 確認項目         | 結果                                                                                                                                                         |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Codex 認証       | Windows CLI 0.98.0 と隔離 Linux CLI 0.177.0 は未ログイン。利用可能だった環境 API キーは公式 OpenAI API で HTTP 401。認証済み Symphony ターンは未実行         |
| pstack の導入    | 隔離 Linux の Codex CLI 0.177.0 で公式 `cursor/plugins` の `pstack@cursor-plugins` 0.15.51 を導入。上流コミットは `8b41f6814e682e6c9614ab8537724a0dc72bdc3a` |
| pstack の検出    | 同じ App Server の `skills/list` で導入前は未検出、導入後は `poteto-mode` を検出。実ターンでの呼び出し、pstack の効果測定は未実施                            |
| 独立検証と Merge | 既存の Evidence Gate と Reconciliation を引き続き使用する。自然発生した実装失敗からの自律修正・Merge の新規実走は認証確保後の検証項目                        |

既存の独立検証を使い、検証ホストに設定したダミーの Codex・Merge・本番資格情報が候補へ継承されないことを確認した。候補は対象の格納パスにもアクセスできず、非 root で実行された。Linux では frozen lockfile の依存復元、Watcher 340件、実験15件、型チェック、Lint、Knip が成功した。全体フォーマット検査に残るのは `docs/verification-prototype.md` と `docs/vm-setup-runbook.md` の既知差分。

隔離 Linux での再現コマンド。検出用スクリプトはモデルターンを開始せず、App Server の応答から起動、ローカル認証状態、スキル検出の真偽値だけを出力する。

```sh
node scripts/codex-execution-smoke.mjs /path/to/isolated-workspace
codex plugin marketplace add cursor/plugins
codex plugin add pstack@cursor-plugins
node scripts/codex-execution-smoke.mjs /path/to/isolated-workspace
```

比較試行では、同一の Codex モデル、推論設定、タスク、実装予算、独立検証の条件を使う。pstack の導入有無とコードベース変更の有無を個別に比較し、実測した通過率、修正試行数、トークン、時間を記録する。今回の検出試験から品質改善の効果は評価していない。[公式 pstack](https://github.com/cursor/plugins/tree/8b41f6814e682e6c9614ab8537724a0dc72bdc3a/pstack)

[機械可読な実行証拠](codex-execution-environment-evidence.json)

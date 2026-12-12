<p align="center"><img src="docs/assets/axiom.svg" width="128" alt="AXIOM ロゴ"></p>

# AXIOM

**Autonomous Software Engineering**

**Specify intent. Constrain behavior. Verify with evidence.**

[English](README.md)

AXIOMは、目的駆動・振る舞い制約・証拠検証に基づく自律型ソフトウェア開発基盤である。

## AXIOM とは

AXIOM はチケット駆動の実装と独立検証を接続する。Symphony がチケットごとに Workspace を割り当て、Codex を起動する。Watcher はタスクイベントを記録し、Slack と Linear に状態を反映し、信頼された証拠と GitLab のマージ観測を照合する。検証済みの変更がマージできるかはポリシーで決める。

## なぜ AXIOM か

コードで判定できる条件を人が個別に確認すると、作業に承認待ちが生じる。再現可能な検証にはエージェントの自己評価より観測結果が必要であり、開発中に新しい事実が分かれば事前計画も陳腐化する。AXIOM は観測可能な契約、短いフィードバック、独立検証を開発サイクルに組み込み、コードベース自体で品質を維持する。

## 開発思想

- **SDD** で目的、要求、制約、バージョン、成功条件を記録する。実装中にプロトタイプで設計仮説を検証する。
- **BDD** で観測可能な結果を実行可能な契約として表し、振る舞いに合うテスト形式を選ぶ。
- **pstack** で探索と反証を進め、実行証拠を判断に使う。
- **決定論的エンジニアリング** でコード構造、型、テスト、運用制約を使い、正しさを強制しやすくする。

[開発原則](docs/philosophy.md)と[リポジトリガイドライン](AGENTS.md)を参照。

## 正本

関心事ごとに一つの正本を維持する。

| 関心事          | 正本                                                            |
| --------------- | --------------------------------------------------------------- |
| Intent          | タスクの目的、関係者の要求、制約、成功条件                      |
| Behavior        | 実行可能な契約、受け入れテスト、型、スキーマ、不変条件          |
| Empirical state | ビルドとテストの結果、検証済みコミット、GitLab と実行環境の観測 |

タスクの変更に合わせて相互の参照を維持する。既存のチケット、コード、イベントストアで紐づけられる。

## アーキテクチャ

実線は既存経路。点線は隔離実験または計画中の統合を示す。Hermes による目的探索と OKD 配信は計画段階。

```mermaid
flowchart LR
    H[Human] --> L[Linear]
    S[Slack] <--> W[AXIOM Watcher]
    L <--> W
    R[AXIOM Runner] --> Y[Symphony]
    L --> Y
    Y --> C[Codex App Server]
    C --> X[Isolated workspace and codebase]
    W --> D[(SQLite task events)]
    X -. isolated experiment .-> V[Independent verifier]
    V -. isolated experiment .-> G[Evidence Gate]
    G -. isolated experiment .-> I[GitLab]
    I --> W
    H -. planned .-> M[Hermes]
    M -. planned .-> L
    P[pstack skills] -. validated in 06B .-> C
    I -. planned delivery .-> O[OKD]
```

[アーキテクチャ](docs/architecture.md)、[ワークフロー設定](docs/workflows.md)、[信頼モデル](docs/trust-model.md)を参照。

## 開発サイクル

目標とするサイクルは、目的探索、要求と振る舞いの契約、仮説とプロトタイプ、実装、独立検証、自律再試行、証拠に基づくマージ、実行環境での検証、継続改善の順に進む。どこまで接続して実証できたかは、下の実装状況に示す。

## 主な機能と実装状況

| 状況           | 範囲                                                                                                           |
| -------------- | -------------------------------------------------------------------------------------------------------------- |
| 実装済み       | Symphony の監視、チケットごとの Workspace、Codex App Server、Linear・Slack 連携、SQLite イベント台帳           |
| 実験で検証済み | 独立検証、SHA に紐づく証拠、保護された GitLab マージ、読み取り専用の照合、06B の認証済み Codex と pstack       |
| 一部統合       | 世代別の起動予約と Workpad を使った自律再試行。07 では実 SQLite と Linear のテスト経路で確認                   |
| 計画中         | 認証済み Symphony・Linear・GitLab の一気通貫の実走、pstack の統制評価、Hermes による目的探索、OKD の実行時検証 |

[実験一覧](docs/experiments.md)から報告書と機械可読な証拠を参照できる。

## 信頼モデルとセキュリティ

実装環境と検証器の権限を分離する。検証器は保護されたポリシーを使い、証拠をコミットと基底に紐づける。マージ用資格情報は信頼されたゲートだけが使用する。台帳は世代、起動予算、観測を再起動後も保持する。ゲートは古い証拠を拒否する。Linear は表示とスケジュールを担い、マージ結果は信頼された台帳から導出する。[信頼モデル](docs/trust-model.md)

## セットアップ

Linux VM に Node.js 24+、pnpm 11+、Elixir 1.19、Erlang 28 を用意する。[セットアップ手順](SETUP.md)に沿って Slack と Linear を設定し、Symphony インスタンスを作成する。

```sh
npm run setup
pnpm install --frozen-lockfile
cp config.example.ts config.ts
./scripts/setup-symphony.sh my-instance customize
codex login status
```

必要に応じて Symphony の実行アカウントで Codex にログインする。インスタンスを設定・ビルドした後、`pnpm start:symphonies` と `pnpm start:watcher` を別ターミナルで実行する。標準経路は認証済み Codex を使う。並行運用の手順は [VM 手順](docs/vm-setup-runbook.md) と[移行ノート](docs/migration.md)を参照。

## ディレクトリ

| パス                                | 責務                                                   |
| ----------------------------------- | ------------------------------------------------------ |
| `watcher/`                          | Supervisor、Watcher、連携機能、SQLite マイグレーション |
| `config/`                           | 型付き Workspace 設定                                  |
| `symphony_template/` と `overlays/` | 上流 Symphony と AXIOM 用のワークフロー設定            |
| `scripts/`                          | インスタンス準備、運用コマンド、実験用検証器           |
| `docs/`                             | アーキテクチャ、運用、過去の実験証拠                   |

## ロードマップ

- 認証済み Symphony と隔離実サービスで、通常経路の一気通貫を検証する。
- 実行可能な仕様と振る舞いベースのテストでコードベースの品質を統制する。
- pstack とコードベースの変更を統制条件下で評価する。
- 実行時検証と OKD 配信を接続する。
- Hermes による目的駆動の統合を探索し、実測した失敗を継続改善に活かす。

## 参考資料と謝辞

AXIOM は SDD、BDD、[pstack](https://github.com/cursor/plugins/tree/main/pstack)、Lauren Tan の [All Code Is Slop (Except Mine)](https://www.youtube.com/watch?v=O_zcc6Xl12g) を参考にし、[OpenAI Symphony](https://github.com/openai/symphony) と [OpenAI Codex](https://github.com/openai/codex) を利用する。上流 Symphony のライセンスは [`symphony_template/LICENSE`](symphony_template/LICENSE) に保持している。

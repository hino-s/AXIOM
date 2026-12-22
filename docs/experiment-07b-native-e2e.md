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

## Phase 3 — 電源断からのクラッシュリカバリー（2026-12-17）

VM の電源断で実験が中断した。最後の journal 書き込みは 12-16 16:18:23（JST）、再起動は 12-17 08:06:15。復旧作業は既存の結果を消さずに行い、作業前に `data/`（WAL を含む DB）、inbox、evidence、policies、未コミットの差分を `~/axiom-crash-snapshot-20261217T080824` に退避した。

### 中断時点の状態

| 対象           | 永続化されていた状態                                                                                              |
| -------------- | ----------------------------------------------------------------------------------------------------------------- |
| SQLite journal | `integrity_check` は ok。WAL 4 MB は未チェックポイントのまま残っていた                                            |
| AXL-1          | Linear `Canceled`。引き継ぎ消失（`after_run` 未実行）で再登録済み。試行枠 [1,1] は保持、MR !2 に候補なし          |
| AXL-2          | Linear `Todo`、試行枠 [1,1] 予約済み、ターン途中。ワークスペースに未コミットの変更（2ファイル）、MR !3 に候補なし |
| AXL-3          | Linear `Todo`、未着手（AXL-1 の再登録）                                                                           |
| Symphony       | 引き継ぎ消失の修正は未コミット、インスタンスのビルドには反映済み                                                  |
| サービス       | Hermes と GitLab は自動起動。Watcher と Symphony の unit は無効化されており、自動起動しなかった                   |

### 見つかった不具合と修正

| #   | 現象                                                                                        | 原因                                                                                                                           | 修正（回帰テスト）                                                                                                                                                                                                                                                                                                         |
| --- | ------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | AXL-2 が再開できない（`before_run` が 200 秒待って失敗し、再試行が続く）                    | 起動枠の予約を解放する手段がない                                                                                               | 保持者の死亡を証明できる場合に1回だけ解放する `recover-gitlab-launch.ts`。証明は再起動後であること、または Symphony 停止かつワークスペース内にプロセスがないこと。判定のない枠、候補がない枠、未完了のチケットに限る（`gitlab-launch-recovery.test.ts` 6件）                                                               |
| 2   | 再起動直後の Codex がスレッドを作れない                                                     | `/etc/codex/requirements.toml` の glob（`~/.codex/*.sqlite*`）を列挙中に、プラグインの一時ディレクトリが消えた（競合、一過性） | 未修正（root 権限が必要）。後述の 3 と 4 で影響を局所化した                                                                                                                                                                                                                                                                |
| 3   | 起動に失敗した実行の `after_run` が、中断した AXL-2 の作業を候補 `7fb6706` として push した | `after_run` は引き継ぎの有無に関係なく実行される                                                                               | 提出フックは Linear が `In Review` のときだけ提出する。状態を観測できなければ提出しない（`gitlab-workspace-hook.test.mjs`、`handoff.test.mjs`）                                                                                                                                                                            |
| 4   | 起動失敗で AXL-2 と AXL-3 の枠が再び消費された                                              | 1 と同じ                                                                                                                       | 1 の停止証明で解放した                                                                                                                                                                                                                                                                                                     |
| 5   | 正しい AXL-2 候補 `2b97ddd` が「受け入れ 0/12（0 reported）」で不合格と判定された           | Watcher の unit は `UMask=0077`。ステージしたファイルをコンテナ（UID 65534）が読めなかった。結果が0件でも判定として扱っていた  | 権限を明示的に設定する。結果0件は判定せず「使用不可」として扱う（`run-node-policy.test.mjs`）                                                                                                                                                                                                                              |
| 6   | 5 の後に同じツリーを再提出すると `unchanged` になり、検証できる head がなくなる             | 判定済みの head は次の試行で検証できない                                                                                       | 判定済みの head と同じツリーでも新しいコミットとして提出する（`handoff.test.mjs`）                                                                                                                                                                                                                                         |
| 7   | AXL-2 のマージ後、合格していた AXL-3 の候補がマージされず、再試行が続いた                   | ゲートは現在の main を親とする1コミットだけをマージし、自動リベースは無効。古いベースの候補を作り直す経路がない                | 検証ジョブはベースが古い候補を検証せずに終了コード4を返す。Watcher は `gitlab-rebase-candidate.mjs` で、候補のポリシーファイルだけを新しい main に載せた1コミットを作り、lease 付きで push する。競合、範囲外の変更、想定外の履歴は拒否する。新しい head は最初から検証する（`rebase.test.mjs` 3件、dispatch のテスト2件） |

1 は修正前の journal の複製で再現し、修正後に解放、再予約、二重予約の拒否を確認した。3、5、6 は旧コードで失敗するテストを先に作り、修正後に通過させた。中断前に未コミットだった引き継ぎ消失の修正も、テスト（`core_test.exs`）を含めてコミットした。Symphony の全テスト 297 件のうち `normal worker exit schedules active-state continuation retry` は、修正前のコードでも10回中1回失敗する時間依存のテストである。

### 復旧の操作

- 早すぎた候補 `7fb6706` は bundle と diff で証拠に保存した（`~/.config/axiom/evidence/AXL-2-premature-candidate-7fb6706.*`。中断時点の差分と一致）。その後 `lab-axl-2` を main に戻し、ワークスペースを中断時点の未コミット状態に戻した。MR !3 のバージョン履歴にも残っている。
- 試行1の誤判定（`verify-3-1`）は journal から消さずに残し、AXL-2 に運用者の注記を追加した。
- 再開後の Symphony の起動時処理が、終了済みの AXL-1 のワークスペースを削除した。内容はスナップショットと `AXL-1-lost-handoff.diff` に残っている。

### 再開後の観測

| 時刻（JST）  | 出来事                                                                                                                                                                              |
| ------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 08:25        | AXL-2 が保存されたワークスペースから再開（同じ試行 [1,1]）                                                                                                                          |
| 08:26:39     | Symphony が `In Review` を検出してエージェントを停止し、`after_run` で `2b97ddd` を提出（引き継ぎ消失の修正を実環境で確認）                                                         |
| 08:27        | 試行1を検証。不具合 5 による誤判定で `Rework`、再試行枠 [1,2] を予約                                                                                                                |
| 08:28        | AXL-3 が引き継ぎ。`after_run` が2回実行されたが、push は1回（`unchanged`）                                                                                                          |
| 08:30        | AXL-2 試行2（`6f49c79`）が引き継ぎ                                                                                                                                                  |
| 08:32〜08:33 | 修正済みランナーで AXL-2 試行2が受け入れ 12/12 で合格し、Evidence Gate がマージを確認。Linear は `GitLab Merged`                                                                    |
| 08:33〜      | AXL-3（`efffcd08`）は受け入れ 9/9 で合格。ただし main が進んだため、ゲートは `unexpected-parent` で拒否した。判定は記録されず、枠も消費しない。再提出の仕組みがないため待機が続いた |
| 08:56        | 不具合 7 の修正後、検証ジョブが終了コード4（ベースが古い）を返し、Watcher が候補を新しい main 上に再構成した（`eb49523`）                                                           |
| 08:57        | `eb49523` を最初から検証し、受け入れ 9/9 で合格。Evidence Gate がマージを確認し、Linear は `GitLab Merged`                                                                          |

二重実行、二重マージ、古い候補の検証はいずれも発生していない。AXL-1 の枠は終了済みチケットのため解放を拒否した。再構成した `eb49523` の slug の2ファイルは元の候補 `efffcd08` と同一で、違いは main から取り込んだ duration の2ファイルだけである。author は元の候補のまま、committer は `AXIOM Rebase`。

## 統合前のレビューと Slack 通知（2026-12-17）

独立したレビュー担当（サブエージェント）に差分を確認させた。Symphony の引き継ぎ時 `after_run` について、次の指摘を受けて2回修正した。

- フックが、停止したエージェントの再起動、ルーティング対象外、トラッカーからの消失でも実行され、別のワークスペース操作と競合しうる。停止の種類を `:cleanup`、`:keep`、`:hand_off` に分け、フックは `:hand_off` だけで実行する。フックが終わるまで issue の claim を保持し、再ディスパッチを防ぐ。
- 完了通知をフック自身の `after` に頼ると、プロセスが kill されたときに claim が残り続ける。オーケストレーターがフックのプロセスを monitor し、終了理由に関係なく `:DOWN` で claim を解放する。
- 中断前の Symphony のテストは issue を `dispatchable` にしておらず、非アクティブ遷移の分岐に到達していなかった（ルーティング対象外の分岐を通過していた）。テストを修正し、ルーティング対象外ではフックが動かないことと、kill されたフックでも claim が解放されることのテストを追加した。

3回目のレビューで合格。残る制約として、オーケストレーター自体が再起動するとフック追跡は失われる（エージェントのタスクと同じ制約）。Symphony の `core_test` には、リトライ待ち時間を検証する時間依存のテストが2件ある（`normal worker exit…`、`abnormal worker exit…`）。修正前のコードでも 8 回中 1 回失敗する。

Slack（Watcher の専用チャンネル）では、AXL-1、AXL-2、AXL-3 のタスクカードと状態タイムラインが journal と一致した。AXL-2 のタイムラインには `Todo → In Review → Rework → In Review → GitLab Merged` がすべて残っている。Symphony 接続スレッドには、再起動時と運用者の停止時の `unavailable`／`available` が記録されている。一方、次の内容は Slack に出ない。

- 電源断の期間（Watcher も停止していたため。再起動後の報告もない）
- 検証の失敗理由（Linear のコメントにだけ出る）
- 候補の再構成
- 起動枠の解放
- マージした SHA
- GitLab MR へのリンク（タスクカードの PR 欄が空）

## 未実施

AXL-2 と AXL-3 は Linear 登録から自動マージまで到達した。Codex 読み取り境界の glob 競合（不具合 2）は、2026-12-21 に root で `host-trust-update-v3.sh` を適用して解消した。`~/.codex` 配下の glob をやめ、状態 DB とその `-wal`/`-shm` を明示的に列挙している。v2 は `/etc/codex/requirements.toml.v2.bak` に保存した。確認結果は次のとおり。

- `check-codex-deny-read.sh` は合格。
- `~/.codex/plugins/cache` 配下で一時ディレクトリの作成と削除を繰り返しながら Codex の起動確認テストを4回実行し、4/4 で thread/start が成功してモデルの応答も完了した。
- `codex sandbox` で直接確認すると、作業ディレクトリと `plugins/cache` のカナリアは読めた。`archived_sessions` と `~/.config/axiom` のカナリア、`state_5.sqlite`、`auth.json` は「許可がありません」で拒否された。

残る制約がある。deny_read の対象パスでも、サンドボックス起動時に存在せず、コマンド実行中に作られたファイルは読める（`archived_sessions` で実測）。`-wal`/`-shm` がこれに当たりうる。glob も起動時に存在するファイルしか展開しないため v2 でも同じはずだが、v2 は未検証。v3 で生じた後退ではない。Codex 更新で DB 名が変わった場合は `check-codex-deny-read.sh` で検出する。

Slack に出ない項目への対応は未実施。修正版の Symphony は 2026-12-21 16:58 JST に再起動して稼働を確認した。共有 GitLab には `exp/07b-bootstrap` を push し、MR !1 を作成した（main への直接 push はしていない）。モックや代替の応答で成功扱いにしていない。

## 完了判定（2026-12-21）

電源断からの復旧（12-17）と Experiment 07B の成功は別に判定する。復旧後の AXL-2/AXL-3 は信頼境界の修正前の実行なので、判定には使わない。新しい信頼境界（axiom-candidate permission profile、境界ゲート合格）の下で実行した AXL-4（初回合格）と AXL-15（自律リトライ）で判定した。AXL-12 は初回で合格したため、自律リトライの証拠にはしていない。機械可読の版は `experiment-07b-native-e2e-evidence.json` の `steps` と `judgment`。

| #   | 項目                       | 判定 | 証拠                                                                                            | 対応コミット              | 残存する問題                               |
| --- | -------------------------- | ---- | ----------------------------------------------------------------------------------------------- | ------------------------- | ------------------------------------------ |
| 1   | Linear のタスク登録        | 成功 | AXL-15 を Todo・`axiom:run`・`kind:request` で登録                                              | 1ddcd71                   | 登録は運用者のスクリプト                   |
| 2   | タスクの検出               | 成功 | 18:30:23 に AXL-15 をディスパッチ。否定対照 AXL-16/AXL-17 はディスパッチ0件                     | 1ddcd71                   | なし                                       |
| 3   | 起動枠の予約               | 成功 | journal 167 `[1,1]`、179 `[1,2]`。全タスクで不変条件が成立                                      | 6284036, 4be8562, f9af864 | なし                                       |
| 4   | 認証済み Codex の起動      | 成功 | profile で起動、境界ゲート 4/4 合格                                                             | a74e4b6, 9b1587a, a0572d1 | Linear 障害時は未検証（Exp 08）            |
| 5   | pstack による実装          | 成功 | AXL-4 の rollout で poteto-mode を読み込み                                                      | a74e4b6                   | AXL-15 では未確認                          |
| 6   | ワークスペースの直接編集   | 成功 | 2回目の試行で Codex が src/roman.* を編集                                                       | 0bbfe8f, 5ec837b          | なし                                       |
| 7   | 候補コミットと MR          | 成功 | MR !11、3050f37（親は main 19fe444 のみ）                                                       | a9f4745, 4d8f8e5          | なし                                       |
| 8   | 独立検証の自動開始         | 成功 | journal 168（exit 3、引き継ぎ前）、172、183                                                     | 6eccc0e                   | なし                                       |
| 9   | 検証失敗後の自律リトライ   | 成功 | 173 不合格（6/9）→ 174 リトライ枠 → 176 Slack → 177 Rework → 179 起動 → 184 新候補 3050f37 合格 | b5a3faa, 6902018          | 初回の不合格は故障注入による（設計どおり） |
| 10  | Evidence Gate の自動マージ | 成功 | 185 のマージ意図の head = 184 の検証済み head = 3050f37。マージは project bot                   | 42a09a1                   | なし                                       |
| 11  | Watcher による着地の確認   | 成功 | 187 confirmed、mergedHead = targetHead = GitLab main                                            | 0bbfe8f                   | なし                                       |
| 12  | Linear と Slack の同期     | 成功 | 190 Linear 反映、176/191 Slack 投稿                                                             | 6902018, 13f9c33          | カードに MR が出ない（AXL-11）             |

### 自律リトライの実証方法（項目9）

初回候補を決定論的に不合格にするため、提出フックに実験専用の故障注入を入れた（`scripts/verification/fault-injection.mjs`）。インスタンスが `AXIOM_FAULT_INJECTION_DIR` を設定し、そこに `<ID>.first-candidate/` があるときに限り、最初の提出だけを用意した不良候補に置き換える。一度きり（`<ID>.consumed` を先に排他的に作る）、ポリシーで許可されたパスのみ、コミットメッセージに注入を明記する。検証そのものは変えていない。

- 不良候補: 減算表記を使わない実装。参照実装は受け入れ 9/9、不良候補は 6/9（候補自身のテストは合格）、stub は 0/9。実験前に測定した。
- 初回候補 b58cc8f: 用意した不良候補とバイト単位で一致（GitLab API で取得して照合）。検証は 6/9 で不合格。期待・実際・再現手順が journal 173 と Linear・Slack に記録された。
- 2回目の候補 3050f37: Codex が不合格の理由をもとに修正。検証側が合格とし、手元の `run-node-policy.mjs` でも 9/9 と候補テストの合格を再現した。
- 検証済み SHA = マージ意図の SHA = マージされた SHA = GitLab main = 3050f37。人間の操作なし。

### 実行対象の制御

障害記録・観測結果・通常の開発要求を Linear のラベルで区別する（`kind:incident` / `kind:observation` / `kind:request`）。Symphony は `axiom:run` を持つチケットだけを実行し（`tracker.required_labels`）、`kind:incident`・`kind:observation` を持つチケットは、ほかに何を持っていても実行しない（`tracker.excluded_labels`、1ddcd71）。回帰テストは旧コードで失敗することを確認した。実運用でも、否定対照 AXL-16/AXL-17 は起動されなかった。境界ゲートの instance-check が、この設定を外した WORKFLOW.md を拒否する。

### 統合の条件

独立レビュー（scripts / watcher+symphony）の指摘を解消してから統合する。共有 GitLab への push は VM に認証情報がないため運用者が行う。

### 独立レビューの経過（2026-12-21）

人間の承認ではなく、独立したレビュー担当エージェントによる検査を統合の条件にした。指摘は修正し、旧コードで失敗するテストを付けてから再レビューした。

| 回  | 範囲                                           | 結果          | 主な指摘と対応                                                                                                                                                                                                                                                                                  |
| --- | ---------------------------------------------- | ------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | 5e0852f..13f9c33（scripts / watcher+symphony） | 不合格（6件） | 否定対照が判定不能でも合格扱い → 判定を pass/breach/inconclusive に分離（6dc370a）。故障注入が書き込み先のリンクを辿る → lstat 検査（3e406d9）。指紋の取りこぼし → パッケージ全体等（6dc370a）。障害通知が発火しない・連投・再起動通知の消失 → ec9ac82。permission_profile の二重指定 → b3d7f31 |
| 2   | 13f9c33..b3d7f31                               | 不合格（4件） | 古い判定ファイルの再利用、ハーネスの空振り合格、不変条件の順序と紐付け → 5b69afa, 56c829c                                                                                                                                                                                                       |
| 3   | b3d7f31..56c829c                               | 不合格（1件） | GitLab 停止の回復証拠なし → 4e86024                                                                                                                                                                                                                                                             |
| 4   | 4e86024                                        | 不合格（1件） | 停止と無関係な行を証拠に数える → 6a737a3（到達不能の専用終了コード 6、障害期間に限定）                                                                                                                                                                                                          |
| 5   | 6a737a3                                        | 合格          | 非ブロッキング: 設定不備による TypeError も終了コード 6 になりうる（error.cause.code で絞る余地）。誤合格にはつながらない                                                                                                                                                                       |

統合: `exp/07b-verification` を `exp/07b-bootstrap` に早送りで統合した。共有 GitLab への push は運用者が行う。

### 残作業の確認（2026-12-22）

07B の完了判定の後に残っていた項目を、リポジトリ・Linear・GitLab・journal で確かめた。

| 項目                             | 状態                                                                                                                                                                            | 証拠                                                 |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------- |
| 12項目の証拠の整理               | 完了（上の判定表）                                                                                                                                                              | `experiment-07b-native-e2e-evidence.json` の `steps` |
| 検証失敗からの自律リトライ       | 完了（AXL-15）                                                                                                                                                                  | journal 173〜187                                     |
| AXL-12 の結果                    | 初回合格でマージ。自律リトライの証拠にはしない                                                                                                                                  | journal 157                                          |
| AXL-6〜11 の誤起動防止           | Backlog・`axiom:run` なしで、ディスパッチされていない                                                                                                                           | Linear、`tracker.required_labels`                    |
| 新規コミットの独立レビューと統合 | 完了。以後のコミットも含めて共有 GitLab main に統合                                                                                                                             | MR !1、MR !2（`b963728`）                            |
| 通知の実環境での発火             | `merged`、`verification-failed`、`verification-not-concluding`、`stalled`、`launch-slot-recovered`、`host-restarted` が発火。境界ゲート失敗の通知は未発火（失敗が起きていない） | journal の `ops_alert`（Slack 受付後に記録）         |
| 共有 GitLab への反映             | 完了                                                                                                                                                                            | MR !2                                                |
| Experiment 08 の開始             | 完了                                                                                                                                                                            | [Experiment 08](experiment-08-fault-recovery.md)     |

残存する問題: Slack カードに MR が出ない（AXL-11）、項目5の pstack 利用は AXL-15 では未確認。

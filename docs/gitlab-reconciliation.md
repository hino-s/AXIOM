# Experiment 03 — GitLab の反映照合

Experiment 04A で追加した現在の復旧ポリシーとタスク単位の照合は、[自律状態照合](gitlab-autonomous-state.md)を参照する。この文書の結果は Experiment 03 の時点のもの。

[Experiment 01](verification-prototype.md) はローカル Git の条件付き更新、[Experiment 02](gitlab-trust-boundary.md) は隔離 GitLab の権限境界と、同じ HTTP 503 が異なる反映状態を表し得ることを確認した。今回は GitLab API の応答を受ける主体と、後から MR とブランチの実状態を照合する Watcher を分ける。[Experiment 02 の実行証拠](gitlab-trust-boundary-evidence.json)

## 既存実装から再利用したもの

- GitHub PR 取得は provider の SHA や状態を正規化し、レビュー準備通知は PR URL と head SHA で重複を判定する。GitLab は別の読み取りアダプターを使い、照合には instance・project・MR・head・base・policy を保持する。[GitHub PR 取得](../watcher/src/integrations/github/pull-requests.ts)・[レビュー準備通知](../watcher/src/watcher/review-ready.ts)
- `task_events` の pending 行と完了行を紐づける仕組み、SQLite の transaction、定期メンテナンスを再利用した。試行を開始する前に行を保存し、観測結果と解決マーカーは同じ transaction に入れる。既存のレビュー再キューは Linear 更新を起点にするため、GitLab 照合はその経路を呼び出さない。[イベントストア](../watcher/src/persistence/task-event-store.ts)・[レビュー再キュー](../watcher/src/watcher/review-requeue.ts)・[Linear 状態照合](../watcher/src/watcher/reconcile-linear-statuses.ts)・[定期メンテナンス](../watcher/src/watcher/start-watcher.ts)

## 確定条件と永続化

| イベント                   | 保存する内容                                                                                                                                        |
| -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `gitlab_verification`      | 既存の Watcher task ID、GitLab instance、project ID、MR IID、head SHA、base SHA、policy version、Verification ID、合否                              |
| `gitlab_merge_intent`      | 合格した検証結果と Merge Intent ID。検証主体が Merge API の直前に発行する                                                                           |
| `gitlab_reconcile_attempt` | API を読む前に予約する試行。待機中 Intent の SQLite 行 ID に紐づける                                                                                |
| `gitlab_merge_observed`    | `confirmed`、`unconfirmed`（`open`・`mismatch`・`invalid-response`・`unavailable`）、または `exhausted`。確定時は候補と現在の target SHA を保存する |
| `gitlab_intent_resolved`   | 確定または予算切れで、以降の自動照合を終えた Intent 行の ID                                                                                         |

受信時に instance、完全な SHA、MR と project ID、policy、Verification ID と Intent ID を検証する。失敗した検証には Intent を付けられない。同一の instance・project・外部 ID を持つ証拠の再配信は同じ行を参照し、同じ ID で内容が異なるものは拒否する。履歴の追加は Intent 単位で行うため、新しい確認結果を古い Intent の観測で書き換える経路はない。[状態と入力境界](../watcher/src/domain/gitlab-reconciliation.ts)・[SQLite への記録](../watcher/src/persistence/gitlab-journal.ts)

確定には MR が `merged` で、検証済み head が保護された `main` の履歴に含まれ、head の唯一の親が検証済み base であることが必要。実機で fast-forward 時の `merge_commit_sha` が `null` と判明したため、その場合は squash SHA も空であること、MR に保存された差分の head と base が検証結果と一致すること、プロジェクトが fast-forward・squash 禁止・自動リベース無効であることも要求する。`main` が進んでいれば GitLab の merge-base API で祖先関係を確認する。[GitLab 読み取り実装](../watcher/src/integrations/gitlab/merge-observation.ts)・[Merge Requests API](https://docs.gitlab.com/api/merge_requests/)・[Merge-base API](https://docs.gitlab.com/api/repositories/#get-merge-base)

HTTP 503 や `opened` の観測は `unconfirmed` として保存する。`opened` は照合時点で反映が見えていないという意味で、送信の有無を断定しない。1 Intent あたりの予算は3回の読み取り開始。プロセスが開始行を書いた後に終了しても、その1回は消費済みとして復元する。次の周期で `exhausted` を保存して打ち切る。失敗した Intent があっても他の照合を継続し、Watcher は Merge API、Slack 通知、Linear 更新を実行しない。

## 実行方法

Watcher と検証主体は別のユーザーで実行する。候補を編集する実装ユーザーは inbox に書き込めないようにし、検証主体を inbox の所有者とする。POSIX では例えば、専用の読み取りグループを設け、inbox を `2750`、レシートを `0640` にする。Watcher は所有者が inbox と異なるファイル、group/other が書き込めるもの、8 KiB を超えるものを取り込まない。親ディレクトリを含め、inbox のパスを実装ユーザーが入れ替えられないようにする。Windows では同等の ACL を設定する。

Watcher に `WATCHER_GITLAB_INSTANCE`、プロジェクトの読み取り専用 `WATCHER_GITLAB_READ_TOKEN`、絶対パスの `WATCHER_GITLAB_INBOX` を設定すると、既存の定期メンテナンスで実行する。設定なしではこの経路は起動しない。検証主体には同じ inbox を `LAB_WATCHER_INBOX` で設定し、`verifier verify` 時に `LAB_WATCHER_TASK_ID` を指定する。既存の verifier が検証結果を発行し、`verifier merge` では紐づけ済み Intent を inbox に原子的に公開してから Merge API を呼ぶ。[Verifier の受け渡し実装](../scripts/gitlab-trust-boundary/lab.mjs)

```sh
# 設定済みの隔離プロジェクトで、現在 Watcher が追跡している task ID を指定する
LAB_WATCHER_TASK_ID=lab:LAB-7 node scripts/gitlab-trust-boundary/lab.mjs verifier verify 7
node scripts/gitlab-trust-boundary/lab.mjs verifier merge "$VERIFICATION_ID"

# 同じ Watcher プロセスを再起動する代わりに、隔離 DB で照合を単発実行できる
node watcher/scripts/reconcile-gitlab.ts /absolute/path/to/lab-watcher.db
node --conditions=test --test watcher/src/watcher/gitlab-reconciliation.test.ts
```

単発コマンドと常駐 Watcher は同じ DB に対して同時に実行しない。試行数は同一の照合処理への並行呼び出しをまとめる設計と、Watcher 1プロセスの前提に基づく。障害を再現するにはループバックのプロキシで、検証主体からの特定 MR の `PUT .../merge` を転送前に 503 とするか、上流 GitLab が 200 を返した後に 503 に置き換える。その後プロキシは Watcher の `GET` を GitLab に通し、SQLite に記録された `open` と `confirmed` を比較する。別 MR だけに GET 503 を返すと、並行する他の照合が進むことも確認できる。

## 実 GitLab の結果

2026年12月10日、ネットワークを公開していない GitLab CE 19.4.12（`4030a7c0930`）の private プロジェクト ID `3` を使用した。実装は Developer、検証は Maintainer、Watcher は Reporter の `read_api` トークン。Watcher のトークンで試した Merge API は HTTP 403。照合を7つの異なる Node プロセスで順に実行し、毎回同じ SQLite DB を開いた。[機械可読な実行証拠](gitlab-reconciliation-evidence.json)

| シナリオ                       | GitLab と SQLite で観測した結果                                                                                                                                                                          |
| ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 正常反映と重複                 | MR !1 の候補 `44f87e33…` を `confirmed`。同じレシートを2ファイルで受信し、その後も再読込したが、検証・Intent・照合開始・確認・解決は各1件。                                                              |
| 送信前の 503                   | MR !2 は上流に送信されず `opened`。照合は `unconfirmed/open`。この MR の GET にも 503 を注入して、後続の状態を `unconfirmed/unavailable` とした。                                                        |
| マージ後の応答消失と履歴の前進 | MR !3 の Merge API は上流で HTTP 200。呼び出し側には503を返した。source branch が別 SHA に進み、`main` が MR !4 の `0186d38f…` に進んだ後も、再起動後の Watcher は MR !3 の `55d41c36…` を `confirmed`。 |
| 並行マージと古い証拠           | 同じベースの MR !5 と !6 は HTTP 422 と200。Watcher は !6 だけを確定した。同じタスクに古い Intent を後から追加すると、その観測は `unconfirmed` となり、!6 の確定記録は保持された。                       |
| 予算と障害隔離                 | GET 503 が続いた MR !2 は、プロセスを再起動しても照合開始3件のまま `exhausted`。その間に !3、!4、!6 が確定した。                                                                                         |
| 検証主体からの受け渡し         | MR !7 は既存 verifier の `verify` と `merge` で作成されたレシートを使用。Watcher は検証・Intent を1件ずつ取り込み、`confirmed` を保存した。                                                              |

照合プロセスから観測された HTTP リクエストはすべて GET。Merge の再送はなく、全 fixture のチケット状態は `Todo` のままだった。障害注入はプロキシで行い、GitLab 側の MR とブランチは実 API から読み取った。ローカルテストでは、SQLite を閉じる前に照合開始だけを保存したケース、同時の poll 呼び出し、異なる内容での ID 再利用、書き換え可能な受信ファイルも検証した。

## Linux の回帰検証

Node 24.22.1 と pnpm 11.25.0 の Linux コンテナで、変更前 `c8bb7ae` の327件と変更後の334件がすべて成功。`pnpm install --frozen-lockfile`、`pnpm typecheck`、`pnpm lint`、`pnpm knip`、Experiment 01・02 の既存14件も成功した。作業ツリー全体の `pnpm format:check` は、既存の `docs/verification-prototype.md` と `docs/vm-setup-runbook.md` の差分だけで失敗した。今回の変更ファイルはフォーマット検査に合格した。前回の Windows 固有の失敗は Linux で再現しなかった。

## 採用・棄却と次の不確実性

既存のイベント履歴で検証・Intent・試行・観測を分離できたため、新しい DB テーブルと配信基盤を追加する案は採用しなかった。Merge API の応答、現在の `main` との SHA 一致、または `merge_commit_sha` のいずれか一つだけを完了条件にする案も棄却した。fast-forward の証拠は、検証と反映を担当できる GitLab 主体と、その間のプロジェクト保護設定を信頼する Experiment 02 の前提を引き継ぐ。

次の実験では、`exhausted` 後にマージが成立した場合を含む読み取り専用の再照合と、確認記録を既存の状態更新経路へ渡してよい条件を検証する。Linear の `Done` 自動化に進む前に、`linear_graphql` と Slack 手動操作も同じ条件を強制できるかを確認する。受信済みファイルの整理と、複数 Watcher プロセスが同一 DB を更新する運用は今回の対象外。

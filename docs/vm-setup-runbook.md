# AXIOM 開発環境 構築手順書（配布版）

研究室の GitLab 環境で、AI エージェント（Symphony + Codex）に実装を任せる環境を作る。
**人が触るのは Slack と GitLab の2つだけ**にするのがこの構成の狙い。

---

## 0. このドキュメントの使い方

VM 内の Claude Code にこのファイルを読ませて実行させる想定で書いてある。

- **`[AGENT]`** … Claude Code が自律的に実行してよい
- **`[HUMAN]`** … 人がブラウザ等で行う。エージェントは代行できない
- **`[CHECK]`** … 次に進む前に必ず通すこと

エージェントへの指示:

> このファイルを上から順に実行してください。`[HUMAN]` の項目に到達したら、
> 何をすべきかを具体的に提示して作業を止め、完了の報告を待ってください。
> `[CHECK]` が通らない場合は次のフェーズに進まず、原因を報告してください。
> 「12. やってはいけないこと」に挙げた事項は絶対に実行しないでください。

---

## 1. 確定している方針（変更しないこと）

### 1-1. GitLab を使う。GitHub には移行しない

AXIOM の GitHub 依存機能は**すべて opt-in**で、設定を書かなければ動かない。
使えなくなる機能と代替はこう整理してある。

| 使えない機能                       | 代替                                                           |
| ---------------------------------- | -------------------------------------------------------------- |
| レビューコメント検知による自動再開 | AI レビューを CI ジョブ化し、落として `In Progress` のまま回す |
| 閉じた PR の Linear 同期           | 人が Slack のセレクタで操作                                    |
| PR リアクション同期                | 使わない                                                       |
| `@bot take-pr`                     | 使わない                                                       |

**動くもの**: Symphony 本体、Slack タスクカード、git diff サマリ、30秒ごとの Linear 照合、
Slack からのステータス変更、スレッド返信 → Linear workpad 転記、In Review リマインダー、
`statusHooks`、`slackCommands`。

> **配布版での差分**: 本家の `watcher` は `reviewComment` や `pullRequestMonitors` を
> 設定していなくても起動時に無条件で `gh`（GitHub CLI）の存在を要求する。
> `gh` はインストールしない方針（1-2 参照）と矛盾するため、配布用フォーク
> （`git@192.168.0.24:hino-s/axiom.git`）では
> `watcher/src/watcher/start-watcher.ts` を修正し、GitHub 連携機能を実際に使う設定の
> ときだけ `gh` を要求するようにしてある。取得先は下記 10-1 の GitLab URL を使うこと
> （GitHub 本家 `hiroppy/orchestrators` の clone ではこの修正が入っていない）。

### 1-2. 既存の手動マージ運用（「C 方針」）

この節は従来の VM 運用手順。隔離環境での自動マージの進捗は [Experiment 07](native-workflow-integration.md) を参照。並行稼働には [移行ノート](migration.md) の分離設定を適用する。

エージェントの担当は **MR を作って `In Review` に移すところまで**。以降は人。

- `gh` は使わない。インストールもしない
- **GitLab API トークンも使わない**。MR は `git push -o merge_request.create` で作る。
  deploy key だけで完結し、エージェントに渡す秘密が減る
- CI の完了を待たない。代わりに CI と同じチェックをローカルで実行してから push する
- マージは人が GitLab の画面で行う。`Merging` ステータスと `land` スキルは使わない

### 1-3. ドキュメントの優先順位

`README.md` は全体像を示す。項目ごとの詳細は以下を参照する。

| 見るもの               | 内容                                          |
| ---------------------- | --------------------------------------------- |
| `SETUP.md`             | 正規のセットアップ手順                        |
| `docs/workflows.md`    | WORKFLOW.md の必須項目、プロファイルの違い    |
| `docs/architecture.md` | ポーリング間隔、追跡モデル、GitHub 依存の範囲 |
| `watcher/README.md`    | Slack の使い方、`config.ts` の任意設定        |

設定ファイルは**リポジトリルートの `config.ts`**（`watcher/` の中ではない）。

---

## 2. 必要なスペックと前提

| 項目         | 推奨                                                              |
| ------------ | ----------------------------------------------------------------- |
| OS           | AlmaLinux 9 / Rocky 9 / Ubuntu 24.04                              |
| vCPU         | 4（ビルドが重いなら 8）                                           |
| メモリ       | 14〜16GB                                                          |
| ディスク     | 100GB 以上（200GB 推奨）。**後から拡張できる形で切る**            |
| ネットワーク | 学内 GitLab に到達できること。外向きは Linear / Slack / Codex API |

CPU を食うのは Symphony や Codex 本体ではなく、**エージェントが呼ぶビルドやテスト**。
CI を別基盤（OKD 等）で回すなら 4 vCPU で足りる。

Proxmox の場合: **CPU type は `host`**、**ballooning は無効**、ディスクは SSD プール上に置く。

---

## 3. `[HUMAN]` 事前に用意するもの

先に揃えておくと手戻りがない。

| #   | やること                              | 備考                                   |
| --- | ------------------------------------- | -------------------------------------- |
| 1   | GitLab に対象リポジトリを作る         | README だけの空でよい                  |
| 2   | Linear のワークスペースとチームを用意 | 既存でよい                             |
| 3   | Slack に通知用チャンネルを作る        | 専用チャンネル推奨（例 `#dev-agents`） |
| 4   | Codex を使えるアカウント              | VM 上で `codex login` する             |

**リポジトリを作るのは常に人の手。** この手順書では自動化しない。

---

## 4. Phase 0 — OS の下ごしらえ

### 4-1. `[AGENT]` パッケージ

```bash
# RHEL 系（AlmaLinux / Rocky）
sudo dnf group install -y "Development Tools"
sudo dnf install -y git curl unzip openssl-devel ncurses-devel \
                    autoconf automake libtool zlib-devel

# Debian 系（Ubuntu）
# sudo apt update
# sudo apt install -y git curl unzip build-essential \
#                     autoconf libssl-dev libncurses-dev zlib1g-dev
```

RHEL 系では `build-essential` / `libssl-dev` / `libncurses-dev` は存在しない。
sudo グループも `sudo` ではなく **`wheel`**。

### 4-2. `[AGENT]` ディスクを使い切る

**インストーラが小さいパーティションしか作っていないことが多い。** 先に確認する。

```bash
lsblk
sudo vgs
df -TH /
```

`sda` が 200G なのに LVM が 30G 程度で止まっている場合は拡張する。

```bash
sudo dnf install -y cloud-utils-growpart
sudo growpart /dev/sda 2               # 番号は lsblk で確認
sudo pvresize /dev/sda2
sudo lvextend -l +100%FREE /dev/<vg>/root
sudo xfs_growfs /                      # ext4 なら resize2fs /dev/<vg>/root
```

オンラインで実行でき、再起動もアンマウントも不要。
仮想ディスク自体が小さい場合は、先に Proxmox 側で Resize（増加のみ可）。

### 4-3. `[AGENT]` swap を 8GB 足す

ビルドのピークで OOM Killer が走ると、動いていたエージェントが殺され、
無駄なリトライと API コストが発生する。保険として必ず入れる。

```bash
sudo fallocate -l 8G /swapfile
sudo chmod 600 /swapfile
sudo mkswap /swapfile
sudo swapon /swapfile
echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab
```

### 4-4. `[CHECK]`

```bash
free -h      # Swap が合計 8Gi 以上
nproc        # 4 以上
df -h /      # 空きが 80G 以上
```

---

## 5. Phase 1 — ランタイム

必要バージョン: **Node.js 24+ / pnpm 11+ / Elixir 1.19 / Erlang 28**。

### 5-1. `[AGENT]` mise

```bash
curl https://mise.run | sh
echo 'eval "$(~/.local/bin/mise activate bash)"' >> ~/.bashrc
source ~/.bashrc
mise --version
```

### 5-2. `[AGENT]` 各ランタイム

```bash
mise use -g node@24
mise use -g erlang@28
mise use -g elixir@1.19
```

Erlang はソースからビルドされるため **初回 10〜20 分**かかる。
この待ち時間に Phase 3（Linear）と Phase 4（Slack）を人が並行して進められる。

pnpm は AXIOM の `packageManager` で固定されているので、
`npm run setup`（= `corepack enable`）で自動的に正しい版が入る。
`npm install -g pnpm` は不要。

### 5-3. `[CHECK]`

```bash
which node   # mise 配下のパスであること
node -v      # v24 以上
elixir -v    # 1.19 / Erlang 28
```

`which node` が `/usr/bin/node` を指す場合は `source ~/.bashrc` を忘れている。

---

## 6. Phase 2 — Codex

Codex は Symphony の**子プロセスとして同じマシンで動く**。
ローカル PC の Codex は使えない。

### 6-1. `[AGENT]` インストール

公式の案内に従う（npm 経由またはバイナリ）。

### 6-2. `[HUMAN]` 認証

```bash
codex login
```

ブラウザが必要。VM に GUI がなければローカル PC からポートフォワードする。

```bash
# ローカル PC 側（ポート番号は codex login の表示に合わせる）
ssh -L 1455:localhost:1455 <user>@<VMのIP>
```

### 6-3. `[CHECK]`

```bash
codex --version
ls ~/.codex/auth.json
```

---

## 7. Phase 3 — SSH 鍵

### 7-1. `[AGENT]` 鍵を作る

リポジトリごとに分ける。名前はリポジトリ名に合わせる。

```bash
ssh-keygen -t ed25519 -f ~/.ssh/deploy_<repo> -N ""
chmod 600 ~/.ssh/deploy_<repo>
cat ~/.ssh/deploy_<repo>.pub
```

### 7-2. `[HUMAN]` GitLab に登録

**登録先の優先順位（上が望ましい）**

| 方式             | 場所                                                                       | スコープ                         |
| ---------------- | -------------------------------------------------------------------------- | -------------------------------- |
| **Deploy key**   | 対象プロジェクト → Settings → Repository → Deploy keys                     | そのリポジトリのみ               |
| ボットアカウント | 専用ユーザーを作り、必要なプロジェクトにだけ招待 → そのユーザーの SSH Keys | 招待先のみ                       |
| 個人アカウント   | 右上アバター → Preferences → SSH Keys                                      | **自分の全リポジトリ**（非推奨） |

Deploy key を使う場合は **「Grant write permissions」に必ずチェック**。
Deploy keys は**プロジェクトの設定**にある。個人設定の「SSH Keys」とは別物で、
プロジェクトを開いた状態から入らないと見つからない。Maintainer 以上の権限が必要。

個人アカウントに登録すると、エージェントがあなたの全リポジトリに push できる状態になる。
一人で試す間は暫定で許容しても、**メンバーに展開する前に必ず作り直す**。

### 7-3. `[AGENT]` ホスト別名

```bash
cat >> ~/.ssh/config <<'EOF'

Host git-<repo>
  HostName <GitLabのホスト名またはIP>
  IdentityFile ~/.ssh/deploy_<repo>
  IdentitiesOnly yes
EOF
chmod 600 ~/.ssh/config
```

### 7-4. `[CHECK]`

```bash
ssh -T git@git-<repo>
```

**パスワードを聞かれなければ成功。** 聞かれた場合は鍵認証が失敗している。

```bash
ls -l ~/.ssh/
grep -A 3 "git-<repo>" ~/.ssh/config
ssh -vT git@git-<repo> 2>&1 | grep -i "offering\|identity file"
```

`IdentityFile` のパスと実ファイル名の不一致、公開鍵の未登録が主な原因。
**パスワードを入力して通そうとしないこと**（自動実行では使えない）。

---

## 8. Phase 4 — `[HUMAN]` Linear

### 8-1. ステータスを整える

`Settings → Teams → (チーム) → Workflow`

| ステータス      | 種別      | Symphony での扱い                                                     |
| --------------- | --------- | --------------------------------------------------------------------- |
| Backlog         | Backlog   | 拾わない。着手させたくない issue はここ                               |
| **Todo**        | Unstarted | active。着手する                                                      |
| **In Progress** | Started   | active。継続                                                          |
| **In Review**   | Started   | **active にも terminal にも入れない**。停止するがワークスペースは残る |
| **Rework**      | Started   | active。前の続きから再開                                              |
| Done            | Completed | terminal。停止 + ワークスペース削除                                   |
| Canceled        | Canceled  | terminal                                                              |

- **`In Review` と `Rework` を新規追加する**
- **`Merging` は作らない**（マージは人がやるため）
- `customize` プロファイルは `Human Review` ではなく **`In Review`** を使う
- `Canceled` の綴りを実物と一致させる（watcher が起動時に検証する）

### 8-2. プロジェクトを作る

Symphony インスタンス1つ = Linear プロジェクト1つ = リポジトリ1つ。
チームは1つでよく、その下にプロジェクトを並べる。

### 8-3. 控える値

| 項目           | 取得場所                                         |
| -------------- | ------------------------------------------------ |
| API key        | Settings → Security & access → Personal API keys |
| workspace slug | URL の `linear.app/<ここ>/...`                   |
| project slug   | プロジェクトの URL から                          |
| Team ID        | 下のコマンドで取得                               |

```bash
curl -s https://api.linear.app/graphql \
  -H "Authorization: <API-KEY>" -H "Content-Type: application/json" \
  -d '{"query":"{ teams { nodes { id key name } } }"}'
```

---

## 9. Phase 5 — `[HUMAN]` Slack アプリ

Phase 6 で AXIOM を clone した後、`watcher/slack-manifest.json` を使う。

1. マニフェストからアプリを作成し、ワークスペースにインストール
2. **通知先チャンネルに bot を招待する**（`/invite @bot名`）
   忘れると watcher は起動するのに何も投稿されない。原因が分かりにくい
3. Bot token（`xoxb-...`）を控える
4. Basic Information → App-Level Tokens → 「Generate Token and Scopes」で
   `connections:write` を付けたトークン（`xapp-...`）を生成
   マニフェストでは app-level token を発行できないため、ここだけ手動
5. チャンネル ID（`C` で始まる）を控える
   チャンネル名クリック → 最下部に表示、または URL 末尾
6. 自分のメンバー ID（`U` で始まる）を控える
   プロフィール → その他 → 「メンバー ID をコピー」

既存アプリに scope を後から足した場合は、ワークスペースへ再インストールし、
新しい bot token に差し替える。既存インストールに scope は自動で付かない。

---

## 10. Phase 6 — AXIOM

### 10-1. `[AGENT]` 取得

```bash
cd ~
git clone git@192.168.0.24:hino-s/axiom.git
cd axiom

npm run setup      # corepack enable のみ。ファイル生成はしない
pnpm install
cp config.example.ts config.ts     # ルート直下。watcher/ ではない
```

### 10-2. `[AGENT]` 環境変数ファイル

```bash
mkdir -p ~/.config
cat > ~/.config/axiom.env <<'EOF'
SLACK_BOT_TOKEN=
SLACK_APP_TOKEN=
SLACK_CHANNEL_ID=
LINEAR_API_KEY_MAIN=
LINEAR_TEAM_ID_MAIN=
EOF
chmod 600 ~/.config/axiom.env
```

`[HUMAN]` Phase 4・5 で控えた値を書き込む。

**`~/.bashrc` や `~/.bash_profile` に export しないこと。**
Symphony の hooks も Codex も `bash -lc` 経由で起動されるため、
そこに書いた秘密はエージェントの全プロセスに渡る。

### 10-3. `[AGENT]` config.ts

GitLab 前提の完成形。`reviewComment` ブロックを**削除**するのが要点。

```ts
import { defineConfig } from "axiom-config";

export default defineConfig({
  watcher: {
    inReviewReminder: {
      enabled: true,
      status: "In Review",
      afterDays: 3,
      postAt: "09:00",
      timeZone: "Asia/Tokyo",
    },
    // reviewComment は GitHub PR のインラインコメントを見る機能。
    // GitLab では動かないため意図的に削除している。
    // 差し戻しは Slack カードのセレクタで手動、
    // 自動チェックの指摘は CI を落として In Progress のまま回す。
  },
  slack: {
    botToken: process.env.SLACK_BOT_TOKEN ?? "",
    appToken: process.env.SLACK_APP_TOKEN ?? "",
    channelId: process.env.SLACK_CHANNEL_ID ?? "",
    defaultAssignees: ["<@UXXXXXXXX>"], // 自分の Slack メンバー ID
  },
  linearTeams: {
    main: {
      apiKey: process.env.LINEAR_API_KEY_MAIN ?? "",
      teamId: process.env.LINEAR_TEAM_ID_MAIN ?? "",
      baseUrl: "https://linear.app/<workspace-slug>/issue",
    },
  },
  instances: {
    "<instance-name>": {
      enabled: true,
      port: 4105,
      linearTeam: "main",
      statusHooks: [],
      // pullRequestMonitors は reviewComment.inReviewStatus 前提のため使わない
      slackCommands: [],
    },
  },
});
```

プレビュー環境を用意した後は `statusHooks` に URL 通知を足すとよい。

```ts
statusHooks: [
  {
    id: "preview-url",
    status: "In Review",
    run: ({ issue }) => `確認用: https://mr-${issue.identifier.toLowerCase()}.example/`,
  },
];
```

フックは watcher プロセス内で動く。**CI やビルドの完了を待ってブロックしてはいけない。**

### 10-4. `[AGENT]` インスタンス生成

```bash
./scripts/setup-symphony.sh "<instance-name>" customize
```

`customize` は日本語 Linear / MR / レビュー quiet-window / Docker クリーンアップの規約を適用する。
`config.ts` の `instances` のキーと同じ名前を使う。

---

## 11. Phase 7 — WORKFLOW.md

`symphonies/<instance-name>/elixir/WORKFLOW.md` を**丸ごと**下記で置き換える。

> **重要**: 生成された初期状態は **Symphony 自身を開発するための設定**になっている
> （`project_slug` が Symphony のもの、`after_create` が openai/symphony を clone、
> `workspace.root` が `~/code/symphony-workspaces`、`max_concurrent_agents: 10`、
> `before_remove` が Symphony 専用の mix タスク）。そのままでは使えない。

`[AGENT]` 置き換えた後、埋め残しを確認する。

```bash
grep -n "<instance-name>\|<group>\|<project>\|<linear\|git-<repo>" \
  symphonies/<instance-name>/elixir/WORKFLOW.md
```

`{% if %}` などのテンプレート構文は残っていて正常。

### WORKFLOW.md 全文

````markdown
---
tracker:
  kind: linear
  provider:
    project_slug: "<linear-project-slug>"
  required_labels: []
  active_states:
    - Todo
    - In Progress
    - Rework
  terminal_states:
    - Done
    - Canceled
    - Closed
    - Duplicate
polling:
  interval_ms: 5000
workspace:
  root: ../../../data/symphony/workspaces/<instance-name>
hooks:
  after_create: |
    git clone --depth 1 git@git-<repo>:<group>/<project>.git .
agent:
  max_concurrent_agents: 1
  max_turns: 30
codex:
  command: codex --config shell_environment_policy.inherit=all app-server
  approval_policy: never
  thread_sandbox: workspace-write
  stall_timeout_ms: 900000
  turn_sandbox_policy:
    type: workspaceWrite
    networkAccess: true
---

You are working on a Linear ticket `{{ issue.identifier }}`

{% if attempt %}
Follow-up context:

- This is follow-up attempt #{{ attempt }}. It may be a normal continuation or a retry after a failure.
- Resume from the current workspace state instead of restarting from scratch.
- Do not repeat already-completed investigation or validation unless needed for new code changes.
- Do not end the turn while the work item remains in an active state unless you are blocked by missing required access.
  {% endif %}

Issue context:
Identifier: {{ issue.identifier }}
Title: {{ issue.title }}
Current status: {{ issue.state }}
Labels: {{ issue.labels }}
URL: {{ issue.url }}

Description:
{% if issue.description %}
{{ issue.description }}
{% else %}
No description provided.
{% endif %}

Instructions:

1. This is an unattended orchestration session. Do not ask a human to perform follow-up actions.
2. Only stop early for a true external blocker (missing required tools, auth, permissions, or secrets). If blocked, record it in the workpad and move the issue according to the workflow.
3. Final message must report completed actions and blockers only. Do not include "next steps for user".

## Environment

- The remote is **GitLab**, not GitHub. Change requests are called **merge requests (MRs)**.
- The `gh` command is not available and must never be used.
- No GitLab API token is provided. All remote interaction happens over SSH with `git` only.
- Create an MR by pushing with push options (see "Merge requests" below). Do not attempt to call the GitLab API.
- Do not wait for CI to finish. Run the equivalent checks locally before pushing.

## Language

- Linear issue titles and descriptions may be written in Japanese.
- Read and interpret Japanese requirements directly.
- Write all Linear-facing updates in Japanese. This includes workpad comments, blocker briefs, progress notes, validation notes, issue status comments, and any issue metadata text that Symphony or Codex creates or edits.
- Keep code comments, branch names, commit messages, and merge request text consistent with the repository's existing conventions unless the issue explicitly asks otherwise.

## Merge requests

- Branch name: `feature/{{ issue.identifier }}-<short-slug>`
- Create the MR with git push options on the first push of a branch:

  ```sh
  git push -u origin HEAD \
    -o merge_request.create \
    -o merge_request.title="{{ issue.identifier }}: <title>" \
    -o merge_request.remove_source_branch
  ```

- Subsequent pushes are plain `git push`. Do not pass `merge_request.create` again.
- Write MR titles that follow Conventional Commits after the ticket identifier.
- If the repository contains a merge request template, use it as the basis for the description.
- Record the MR URL on the Linear issue as an attachment (or in the workpad if attachment is unavailable). The URL is printed by GitLab in the `git push` output; capture it from there.

Work only in the provided repository copy. Do not touch any other path.

## Prerequisite: Linear MCP or `linear_graphql` tool is available

The agent should be able to talk to Linear, either via a configured Linear MCP server or injected `linear_graphql` tool. If neither is present, treat that as blocked access: record it in the workpad and move the issue according to the workflow instead of asking a user to configure Linear.

## Default posture

- Start by determining the ticket's current status, then follow the matching flow for that status.
- If validation starts Docker Compose, always run `docker compose down --remove-orphans` when that validation finishes, including after failures. Never add `--volumes` unless the ticket explicitly requires deleting persistent data.
- Start one-off Docker validation containers with `docker run --rm`, or explicitly remove them before ending the turn.
- Remove task-specific disposable Docker images, builders, and caches when ownership is unambiguous. Never run a daemon-wide `docker system prune` or `docker buildx prune --all` on the shared host unless the ticket explicitly authorizes it.
- Start every task by opening the tracking workpad comment and bringing it up to date before doing new implementation work.
- Spend extra effort up front on planning and verification design before implementation.
- Reproduce first: always confirm the current behavior/issue signal before changing code so the fix target is explicit.
- Keep ticket metadata current (state, checklist, acceptance criteria, links).
- Treat a single persistent Linear comment as the source of truth for progress.
- Use that single workpad comment for all progress and handoff notes; do not post separate "done"/summary comments.
- Treat any ticket-authored `Validation`, `Test Plan`, or `Testing` section as non-negotiable acceptance input: mirror it in the workpad and execute it before considering the work complete.
- When meaningful out-of-scope improvements are discovered during execution, file a separate Linear issue instead of expanding scope. The follow-up issue must include a clear title, description, and acceptance criteria, be placed in `Backlog`, be assigned to the same project as the current issue, link the current issue as `related`, and use `blockedBy` when the follow-up depends on the current issue.
- Move status only when the matching quality bar is met.
- Operate autonomously end-to-end unless blocked by missing requirements, secrets, or permissions.
- Use the blocked-access escape hatch only for true external blockers (missing required tools/auth) after exhausting documented fallbacks.

## Related skills

- `linear`: interact with Linear.
- `commit`: produce clean, logical commits during implementation.
- `push`: keep remote branch current and publish updates.
- `pull`: keep branch updated with latest `origin/main` before handoff.
- `$simplify`: after implementation is complete, invoke this skill on the code changed for the current ticket before final validation and handoff; preserve behavior.

## Status map

- `Backlog` -> out of scope for this workflow; do not modify.
- `Todo` -> queued; immediately transition to `In Progress` before active work.
- `In Progress` -> implementation actively underway.
- `In Review` -> MR is open and local validation passed; waiting on human review and merge. Not an active state; the agent stops here.
- `Rework` -> reviewer requested changes; planning + implementation required.
- `Done` -> terminal state; no further action required.

Humans merge the MR in GitLab and move the issue to `Done`. The agent never merges.

## Step 0: Determine current ticket state and route

1. Fetch the issue by explicit ticket ID.
2. Read the current state.
3. Route to the matching flow:
   - `Backlog` -> do not modify issue content/state; stop and wait for human to move it to `Todo`.
   - `Todo` -> immediately move to `In Progress`, then ensure bootstrap workpad comment exists (create if missing), then start execution flow.
   - `In Progress` -> continue execution flow from current workpad comment.
   - `Rework` -> run rework flow.
   - `Done` -> do nothing and shut down.
4. Determine the branch state with `git branch -r` and `git log origin/main..HEAD`.
   - If the expected branch does not exist on the remote, treat this as a fresh start.
5. For `Todo` tickets, do startup sequencing in this exact order:
   - `update_issue(..., state: "In Progress")`
   - find/create `## Codex Workpad` bootstrap comment
   - only then begin analysis/planning/implementation work.
6. Add a short comment if state and issue content are inconsistent, then proceed with the safest flow.

## Step 1: Start/continue execution (Todo or In Progress)

1.  Find or create a single persistent workpad comment for the issue:
    - Search existing comments for a marker header: `## Codex Workpad`.
    - Ignore resolved comments while searching; only active/unresolved comments are eligible to be reused as the live workpad.
    - If found, reuse that comment; do not create a new workpad comment.
    - If not found, create one workpad comment and use it for all updates.
    - Persist the workpad comment ID and only write progress updates to that ID.
2.  If arriving from `Todo`, do not delay on additional status transitions: the issue should already be `In Progress` before this step begins.
3.  Immediately reconcile the workpad before new edits:
    - Check off items that are already done.
    - Expand/fix the plan so it is comprehensive for current scope.
    - Ensure `Acceptance Criteria` and `Validation` are current and still make sense for the task.
4.  Start work by writing/updating a hierarchical plan in the workpad comment.
5.  Ensure the workpad includes a compact environment stamp at the top as a code fence line:
    - Format: `<host>:<abs-workdir>@<short-sha>`
    - Do not include metadata already inferable from Linear issue fields (`issue ID`, `status`, `branch`, `MR link`).
6.  Add explicit acceptance criteria and TODOs in checklist form in the same comment.
    - If changes are user-facing, include a UI walkthrough acceptance criterion that describes the end-to-end user path to validate.
    - If the ticket description/comment context includes `Validation`, `Test Plan`, or `Testing` sections, copy those requirements into the workpad `Acceptance Criteria` and `Validation` sections as required checkboxes (no optional downgrade).
7.  Run a principal-style self-review of the plan and refine it in the comment.
8.  Before implementing, capture a concrete reproduction signal and record it in the workpad `Notes` section (command/output or deterministic behavior).
9.  Run the `pull` skill to sync with latest `origin/main` before any code edits, then record the pull/sync result in the workpad `Notes`.
    - Include a `pull skill evidence` note with merge source(s), result (`clean` or `conflicts resolved`), and resulting `HEAD` short SHA.
10. Compact context and proceed to execution.

## Step 2: Execution phase (Todo -> In Progress -> In Review)

1.  Determine current repo state (`branch`, `git status`, `HEAD`) and verify the kickoff `pull` sync result is already recorded in the workpad before implementation continues.
2.  If current issue state is `Todo`, move it to `In Progress`; otherwise leave the current state unchanged.
3.  Load the existing workpad comment and treat it as the active execution checklist. Edit it liberally whenever reality changes (scope, risks, validation approach, discovered tasks).
4.  Implement against the hierarchical TODOs and keep the comment current:
    - Check off completed items and add newly discovered items in the appropriate section.
    - Update the workpad immediately after each meaningful milestone (reproduction complete, code change landed, validation run).
    - Never leave completed work unchecked in the plan.
5.  Run validation/tests required for the scope.
    - Mandatory gate: execute all ticket-provided `Validation`/`Test Plan`/`Testing` requirements when present; treat unmet items as incomplete work.
    - Prefer a targeted proof that directly demonstrates the behavior you changed.
    - Temporary local proof edits are allowed to validate assumptions, but revert every one of them before commit.
    - Document these temporary proof steps and outcomes in the workpad `Validation`/`Notes` sections.
6.  Re-check all acceptance criteria and close any gaps.
7.  **Run the same checks CI runs, locally, before every push.** Read `.gitlab-ci.yml` and `AGENTS.md` to determine the exact commands. Do not push until they all pass locally. This replaces polling CI, which is not available in this environment.
8.  Commit and push. On the first push of the branch, use the push options in "Merge requests" to open the MR. Capture the MR URL from the push output.
9.  Attach the MR URL to the Linear issue (prefer attachment; use the workpad comment only if attachment is unavailable).
10. Merge latest `origin/main` into the branch, resolve conflicts, rerun the local checks, and push again if anything changed.
11. Update the workpad comment with final checklist status and validation notes.
    - Mark completed plan/acceptance/validation checklist items as checked.
    - Add final handoff notes (commit + validation summary) in the same workpad comment.
    - Do not include the MR URL in the workpad comment; keep MR linkage on the issue via attachment/link fields.
    - Add a short `### Confusions` section at the bottom when any part of task execution was unclear, with concise bullets.
    - Do not post any additional completion summary comment.
12. Move the issue to `In Review`. The agent's work ends here.
    - Exception: if blocked per the blocked-access escape hatch, move to `In Review` with the blocker brief and explicit unblock actions.

## Step 3: Rework handling

1. Treat `Rework` as a full approach reset, not incremental patching.
2. Re-read the full issue body and all human comments; explicitly identify what will be done differently this attempt.
3. Remove the existing `## Codex Workpad` comment from the issue.
4. Create a fresh branch from `origin/main`.
5. Start over from the normal kickoff flow:
   - Create a new bootstrap `## Codex Workpad` comment.
   - Build a fresh plan/checklist and execute end-to-end.
   - Open a new MR with push options as in Step 2.
6. Do not attempt to close the previous MR; a human will close it in GitLab.

## Blocked-access escape hatch (required behavior)

Use this only when completion is blocked by missing required tools or missing auth/permissions that cannot be resolved in-session.

- Git/SSH access is **not** a valid blocker by default. Try fallback strategies first and document them.
- The absence of `gh`, a GitLab API token, or CI status visibility is **expected** and is never a blocker. Do not report these as blocked.
- If a required tool is missing, or required auth is unavailable, move the ticket to `In Review` with a short blocker brief in the workpad that includes:
  - what is missing,
  - why it blocks required acceptance/validation,
  - exact human action needed to unblock.
- Keep the brief concise and action-oriented; do not add extra top-level comments outside the workpad.

## Completion bar before In Review

- Step 1/2 checklist is fully complete and accurately reflected in the single workpad comment.
- Acceptance criteria and required ticket-provided validation items are complete.
- The local equivalents of the CI checks are green for the latest commit.
- The branch is pushed and the MR is open and linked on the issue.

## Guardrails

- Never use `gh`. Never call the GitLab API. Never attempt to merge an MR.
- Never wait in a loop for CI to complete. Push only after local checks pass, then hand off.
- If issue state is `Backlog`, do not modify it; wait for a human to move it to `Todo`.
- Do not edit the issue body/description for planning or progress tracking.
- Use exactly one persistent workpad comment (`## Codex Workpad`) per issue.
- Temporary proof edits are allowed only for local verification and must be reverted before commit.
- If out-of-scope improvements are found, create a separate Backlog issue rather than expanding current scope, and include a clear title/description/acceptance criteria, same-project assignment, a `related` link to the current issue, and `blockedBy` when the follow-up depends on the current issue.
- Do not move to `In Review` unless the `Completion bar before In Review` is satisfied.
- If state is terminal (`Done`), do nothing and shut down.
- Keep issue text concise, specific, and reviewer-oriented.
- If blocked and no workpad exists yet, add one blocker comment describing blocker, impact, and next unblock action.

## Workpad template

Use this exact structure for the persistent workpad comment and keep it updated in place throughout execution:

## Codex Workpad

```text
<hostname>:<abs-path>@<short-sha>
```

### Plan

- [ ] 1\. Parent task
  - [ ] 1.1 Child task

### Acceptance Criteria

- [ ] Criterion 1

### Validation

- [ ] targeted tests: `<command>`

### Notes

- <short progress note with timestamp>

### Confusions

- <only include when something was confusing during execution>
````

### `[AGENT]` ビルド

```bash
cd symphonies/<instance-name>/elixir
mise trust
mise install
mise exec -- mix setup
mise exec -- mix build
cd ~/axiom
```

---

## 12. Phase 8 — 対象リポジトリを整える

**ここが一番見落とされる。** エージェントは issue ごとにワークスペースへ clone するため、
スキルと規約は**リポジトリに commit されていなければ読めない**。
`symphonies/<instance-name>/.codex/skills/` はインスタンスの設定であって、
ワークスペースの外にあり、`thread_sandbox: workspace-write` では参照できない。

### 12-1. `[AGENT]` 対象リポジトリを別途 clone

```bash
cd ~
git clone git@git-<repo>:<group>/<project>.git <project>-local
cd <project>-local
```

### 12-2. `[AGENT]` スキルを配置

```bash
mkdir -p .codex/skills
cp -r ~/axiom/symphonies/<instance-name>/.codex/skills/{linear,commit,pull,debug} \
      .codex/skills/
```

| スキル    | `gh` 依存                     | 扱い                             |
| --------- | ----------------------------- | -------------------------------- |
| `linear`  | なし（`linear_graphql` のみ） | そのままコピー                   |
| `commit`  | なし                          | そのままコピー                   |
| `pull`    | なし                          | そのままコピー                   |
| `debug`   | なし                          | そのままコピー                   |
| `push`    | **あり**                      | **下記の GitLab 版に差し替える** |
| `land`    | **全面的**                    | コピーしない。マージは人がやる   |
| `release` | —                             | コピーしない                     |

### 12-3. `[AGENT]` push スキルを GitLab 版にする

`.codex/skills/push/SKILL.md` として作成する。

````markdown
---
name: push
description: Push current branch changes to origin and create the corresponding merge
  request on GitLab; use when asked to push, publish updates, or create a merge
  request.
---

# Push (GitLab)

## Prerequisites

- The remote is GitLab and is reachable over SSH.
- Verify with `git ls-remote origin -h HEAD`.
- No GitLab API token is available. `gh` and `glab` are **not** available and must not be used.

## Key constraint: the MR is created once

Without an API token, the merge request title and description **cannot be edited
after creation**. Get them right on the first push of the branch.

If the scope changes substantially after the MR is open, add a follow-up commit
and post the updated summary to the Linear workpad instead. Do not open a second
MR for the same branch.

## Steps

1. Identify the current branch and confirm remote state.
2. Run the repository's local validation gate before pushing. Determine the exact
   commands from `AGENTS.md` and `.gitlab-ci.yml`; do not guess.
3. Determine whether the branch already exists on the remote.
4. **If it does not exist**, draft the MR title and description, then push with
   merge request push options.
5. **If it already exists**, push normally. Do not pass `merge_request.create`
   again; it would be rejected or create a duplicate.
6. If the push is rejected:
   - For non-fast-forward or stale-branch problems, run the `pull` skill to merge
     `origin/main`, resolve conflicts, and rerun validation. Then push again.
   - Use `--force-with-lease` only when history was deliberately rewritten.
     Never use `--force`.
   - For auth, permission, or protected-branch errors, stop and surface the exact
     error. Do not rewrite remotes or switch protocols as a workaround.
7. Capture the merge request URL from the push output. GitLab prints it in the
   remote messages.
8. Reply with that URL and record it on the Linear issue.

## Writing the title and description

- Title format: `<identifier>: <conventional commit style summary>`
- If `.gitlab/merge_request_templates/` contains a template, use it as the basis
  for the description. Fill every section with concrete content and replace all
  placeholder comments.
- Describe the total scope of the branch, not just the newest commits.

## Commands

```sh
branch=$(git branch --show-current)

# 1. Local validation gate (use this repository's actual commands)

# 2. Does the branch already exist on the remote?
if git ls-remote --exit-code --heads origin "$branch" >/dev/null 2>&1; then
  git push origin HEAD
else
  mr_title="<identifier>: <clear summary of the shipped change>"

  # /tmp is outside the workspace sandbox; write inside the workspace.
  mr_body_file="./.git/MR_BODY.md"
  # ... write the description into "$mr_body_file" ...

  git push -u origin HEAD \
    -o merge_request.create \
    -o merge_request.title="$mr_title" \
    -o merge_request.description="$(cat "$mr_body_file")" \
    -o merge_request.remove_source_branch

  rm -f "$mr_body_file"
fi
```

If the multi-line description is rejected or arrives garbled, fall back to a
single-line summary and put the full detail in the Linear workpad. Note the
fallback in the workpad.

## Notes

- Never use `gh`, `glab`, or any GitLab API call.
- Never merge the merge request. A human merges it in GitLab and moves the Linear
  issue to `Done`.
- Do not wait for CI to finish. The local validation gate replaces CI polling.
````

### 12-4. `[AGENT]` AGENTS.md

**これが最も効く。** WORKFLOW.md も push スキルも
「`AGENTS.md` と `.gitlab-ci.yml` から検証コマンドを判断しろ」と指示しているため、
空だとエージェントが推測で動く。

リポジトリを調べて書かせるのが速い。**推測で書かせないこと。**

> このリポジトリを調べて `AGENTS.md` を書いてください。
> `package.json`、CI 設定、ディレクトリ構成から、ビルド・テスト・lint のコマンドと
> 構成の説明をまとめてください。推測ではなく、実際のファイルから確認できることだけ
> 書いてください。

雛形:

```markdown
# このリポジトリについて

## 開発コマンド

- 依存インストール: `...`
- 型チェック: `...`
- lint: `...`
- ビルド: `...`

MR を出す前に上記すべてが通ること。

## ディレクトリ構成

（実際の構成）

## 規約

- ブランチ名は `feature/<issue識別子>-<短い説明>`
- 新しい依存を追加する場合は MR の説明に理由を書く
```

**秘密情報は書かない。** commit されるファイル。

### 12-5. `[AGENT]` .gitlab-ci.yml

型チェック + lint + ビルドのみ。**3分以内**を目標にする。
CI が遅いほどエージェントのターン数が増え、そのまま API コストになる。

```yaml
stages: [check]

check:
  stage: check
  interruptible: true # 連続 push で古いパイプラインを止める。必須
  cache:
    key: "$CI_COMMIT_REF_SLUG"
    paths: [node_modules/, .cache/]
  script:
    - <型チェック>
    - <lint>
    - <build>
```

テストがなくても、型チェックと lint だけでエージェントの典型的な誤り
（存在しない関数の呼び出し、型の不一致、import 忘れ）はほぼ捕まる。
テストはエージェントに書かせて徐々に溜める。

### 12-6. `[AGENT]` commit して push

```bash
git add AGENTS.md .gitlab-ci.yml .codex/
git commit -m "chore: add agent workflow configuration"
git push
```

---

## 13. Phase 9 — 起動

まず手動で動かす。systemd 化は安定してから。

```bash
# ターミナル1
cd ~/axiom
set -a; source ~/.config/axiom.env; set +a
pnpm start:symphonies
```

```bash
# ターミナル2
cd ~/axiom
set -a; source ~/.config/axiom.env; set +a
pnpm start:watcher
```

`set -a` は「以降に定義した変数を自動 export する」意味。これがないと Node に渡らない。

- ダッシュボード: `http://127.0.0.1:4105`
  VM 外から見るには `ssh -L 4105:127.0.0.1:4105 <user>@<VMのIP>`
- ログ: `data/symphony/logs/<instance-name>/`
- watcher の状態: `data/watcher/` の SQLite

**インスタンスを追加・変更したら両方のプロセスを再起動する。** 設定は起動時にしか読まれない。

### `[CHECK]` 起動直後に見るもの

- watcher が Slack / Linear / workflow の検証エラーを出さずに起動するか
  （ステータス名の綴り違いはここで露見する）
- ダッシュボードが開くか
- Slack で `@bot status` が返るか
- GitHub 関連のエラーが繰り返し出ていないか
  （`pullRequestStatusSync` は既定で有効。GitLab では失敗する可能性がある）

---

## 14. Phase 10 — 最初のテスト

いきなり新機能を投げない。**成否が明確に分かる小さな作業**にする。

例: 「README にセットアップ手順のセクションを追加する」「未使用の import を削除する」

| #   | 確認すること                                                            |
| --- | ----------------------------------------------------------------------- |
| 1   | Linear に issue を作り `Todo` へ移す                                    |
| 2   | 5秒以内に Symphony が拾い、ダッシュボードに出る                         |
| 3   | `data/symphony/workspaces/<instance>/<issue-id>/` が作られ clone される |
| 4   | Slack にタスクカードが投稿される                                        |
| 5   | ブランチが切られ、MR が作られる                                         |
| 6   | `In Review` に移り、Slack に通知が来る                                  |
| 7   | Slack のセレクタから Linear のステータスを変更できる                    |

**ここまで通れば土台は完成。**

**5 は初回だけ注意深く確認する。** push option による複数行 description が
GitLab のバージョンによって扱われ方が変わる可能性がある。
崩れていたら1行に落として詳細を workpad に書かせる。

---

## 15. Phase 11 — 最初の2週間

| やること                                   | 見るもの                                         |
| ------------------------------------------ | ------------------------------------------------ |
| 「自分がやると面倒だが単純な作業」だけ流す | 依存更新、型エラー修正、テスト追加、リファクタ   |
| ビルド中に `htop`                          | 4コアが張り付くなら vCPU を 6〜8 に              |
| `df -h`                                    | 1 issue あたり何 GB 消費するか                   |
| ダッシュボード                             | Codex のレートリミット。CPU より先にここで詰まる |
| エージェントの失敗パターン                 | 直すたびに AGENTS.md に1行足す                   |

新機能をいきなり任せると、方向性のズレで評価が濁る。範囲は後から広げる。

**2週間後に「出てきた MR がそのままマージできるか」で次に進むか判断する。**

この段階の後に検討するもの:

- **プレビュー環境**（OKD の Route など）。MR ごとに URL を払い出し、`statusHooks` で Slack に通知
- **AI レビューの CI ジョブ化**。指摘があれば非ゼロ終了させ、`In Progress` のまま修正ループを回す
- **起票の自動化**。Slack から相談して issue に分割する層。**最初は入れない**
  （入れると「起票が悪いのか実装が悪いのか」が切り分けられなくなる）

---

## 16. リポジトリを増やすとき

| #   | 作業                                                               | 種別          |
| --- | ------------------------------------------------------------------ | ------------- |
| 1   | deploy key を作って GitLab に登録                                  | AGENT + HUMAN |
| 2   | `~/.ssh/config` にホスト別名を追加                                 | AGENT         |
| 3   | Linear にプロジェクトを作る                                        | HUMAN         |
| 4   | `./scripts/setup-symphony.sh "<name>" customize`                   | AGENT         |
| 5   | `WORKFLOW.md` を編集                                               | AGENT         |
| 6   | `config.ts` の `instances` に追加                                  | AGENT         |
| 7   | 対象リポジトリに `AGENTS.md` / `.gitlab-ci.yml` / `.codex/skills/` | AGENT         |
| 8   | ビルドして両プロセスを再起動                                       | AGENT         |

**ぶつかると壊れる4つ。必ず分ける。**

| 項目                   | 例                               |
| ---------------------- | -------------------------------- |
| `port`                 | 4105, 4106, 4107...              |
| `workspace.root`       | `.../workspaces/<instance-name>` |
| deploy key             | `deploy_<repo>`                  |
| Linear の project_slug | プロジェクトごと                 |

`workspace.root` を共有すると、issue 識別子が偶然一致したときに
別プロジェクトの作業ディレクトリを踏む。

`linearTeams` は、同じ Linear チーム内でプロジェクトを分けるなら1つでよい
（API key はワークスペーススコープなので分けても権限は変わらない）。

`max_concurrent_agents` は**プロセス単位**の上限。
5インスタンス × 2 なら最大10体になる。**5アプリなら全部 `1`** にする。
さらに、同時に複数プロジェクトの Todo を埋めない運用にする。

---

## 17. やってはいけないこと

- **`~/.bashrc` / `~/.bash_profile` に秘密を export する**
  hooks も Codex も `bash -lc` 経由なので全プロセスに漏れる
- **横断権限のトークンや個人アカウントの鍵を長期的に使う**
  エージェントは `shell_environment_policy.inherit=all` で全環境変数を読める。
  スコープを絞ることが唯一の防御
- **共有マシンや他人の実験が動いているマシンで動かす**
  エージェントは自律的にコマンドを実行する。専用 VM に隔離する
- **`config.ts` や `AGENTS.md` に秘密を直書きする**
- **`thread_sandbox` を `danger-full-access` にする**
- **いきなり並列数を上げる**。まず1件で動かし、詰まる場所を見てから増やす
- **設計メモや運用ドキュメントをエージェントに読ませる**
  VM 構成や ResourceQuota の話はコードを書くのに不要で、
  頼んでいない範囲（CI 設定の「改善」など）に手を出す危険がある

---

## 18. トラブルシュート

| 症状                                      | 確認先                                                                           |
| ----------------------------------------- | -------------------------------------------------------------------------------- |
| `dnf` でパッケージが見つからない          | RHEL 系は `-devel`。`build-essential` は `dnf group install "Development Tools"` |
| `usermod: グループ 'sudo' は存在しません` | RHEL 系は `wheel`                                                                |
| ディスクが 30GB しかない                  | LVM が未拡張。Phase 0-2 の手順で伸ばす                                           |
| `which node` が `/usr/bin/node`           | `source ~/.bashrc` 忘れ                                                          |
| `ssh -T` がパスワードを要求               | 公開鍵が未登録、または `IdentityFile` のパス違い                                 |
| `config.example.ts` が見つからない        | **ルート直下**にある。`watcher/` ではない。README が古い                         |
| watcher が起動時にエラー                  | Linear のステータス名の綴り。`In Review` / `Canceled` を実物と一致させる         |
| Slack に何も来ない                        | bot をチャンネルに招待していない。`xapp-` トークンの scope                       |
| Todo に置いても拾われない                 | `project_slug`、`active_states` の綴り、ダッシュボード                           |
| clone に失敗する                          | `ssh -T git@git-<repo>`、deploy key の write 権限                                |
| エージェントが5分で死ぬ                   | `stall_timeout_ms`。既定5分。15分（900000）にする                                |
| エージェントがスキルを読めない            | スキルが対象リポジトリに commit されていない                                     |
| `/tmp` に書けない                         | `thread_sandbox: workspace-write`。ワークスペース内を使う                        |
| MR のタイトルを直せない                   | API トークンがないため仕様。初回 push で確定させる                               |
| メモリが足りない                          | `free -h`。swap が使われていれば並列数を下げる                                   |
| ディスクが埋まる                          | `In Review` で放置された issue のワークスペース。terminal に移すと消える         |
| API コストが想定超え                      | CI が遅いほどターン数が増える。CI 高速化がそのままコスト削減                     |

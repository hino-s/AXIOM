// Prints the actual AXIOM state a new session needs before resuming work (read-only).
//   node scripts/axiom-status.mjs [--json]
// Each check runs independently; a failing check is reported, never hidden.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const root = resolve(import.meta.dirname, "..");

const run = (cmd, args, options = {}) => {
  try {
    return {
      ok: true,
      out: execFileSync(cmd, args, {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 120_000,
        ...options,
      }).trim(),
    };
  } catch (error) {
    return {
      ok: false,
      out:
        String(error.stdout ?? "").trim() ||
        String(error.stderr ?? error.message)
          .trim()
          .split("\n")
          .at(-1),
    };
  }
};

export async function collect() {
  const services = Object.fromEntries(
    ["axiom-watcher", "axiom-symphonies", "axiom-gitlab", "axiom-boundary-gate.timer"].map(
      (unit) => [unit, run("systemctl", ["--user", "is-active", unit]).out],
    ),
  );
  // Every enabled Symphony instance of the runtime config (config.ts, git-ignored), sorted by name:
  // the boundary gate fingerprints WORKFLOW.md files in argument order, and run-axiom.sh and the
  // gate timer pass them in this same (alphabetical) order.
  let instances = [];
  try {
    const config = (await import(pathToFileURL(`${root}/config.ts`).href)).default;
    instances = Object.entries(config.instances ?? {})
      .filter(([, instance]) => instance.enabled !== false)
      .map(([name, instance]) => ({ name, port: instance.port }))
      .sort((a, b) => (a.name < b.name ? -1 : 1));
  } catch {
    instances = [];
  }
  const symphony = Object.fromEntries(
    instances.map(({ name, port }) => {
      const state = run("curl", ["-s", "-m", "5", `127.0.0.1:${port}/api/v1/state`]);
      try {
        const s = JSON.parse(state.out);
        return [name, { counts: s.counts, running: s.running.map((r) => r.issue_identifier) }];
      } catch {
        return [name, "unreachable"];
      }
    }),
  );
  const gate = instances.length
    ? run("node", [
        `${root}/scripts/codex-boundary/gate.mjs`,
        "--check-only",
        ...instances.map(({ name }) => `${root}/symphonies/${name}/elixir/WORKFLOW.md`),
      ])
    : { ok: false, out: "no enabled Symphony instance in config.ts" };
  const invariants = run("node", [
    `${root}/watcher/scripts/check-journal-invariants.ts`,
    `${root}/data/watcher/watcher.db`,
  ]);
  const metrics = run("node", [`${root}/scripts/metrics/journal-metrics.mjs`]);
  // The VM dashboard (Experiment 11): page freshness from the trusted server's /healthz, the last
  // render result from systemd (render-vm.mjs exits non-zero when a page is refused or fails), and
  // the dashboard version (confirmed lab merge) the page was rendered from.
  const healthz = run("curl", ["-s", "-m", "5", "127.0.0.1:8090/healthz"]);
  let page = "unreachable";
  try {
    const h = JSON.parse(healthz.out);
    if (typeof h.ok === "boolean" && typeof h.renderedAt === "string")
      page = { ok: h.ok, renderedAt: h.renderedAt };
  } catch {}
  const renderResult =
    run("systemctl", [
      "--user",
      "show",
      "axiom-dashboard-vm-render.service",
      "-p",
      "Result",
      "--value",
    ]).out || "unknown";
  let head = null;
  try {
    const sha = readFileSync(
      `${process.env.HOME}/.config/axiom/experiments/11/site/.dashboard-head`,
      "utf8",
    ).trim();
    head = /^[0-9a-f]{40}$/.test(sha) ? sha.slice(0, 12) : null;
  } catch {}
  return {
    at: new Date().toISOString(),
    bootId: readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim(),
    git: {
      branch: run("git", ["-C", root, "branch", "--show-current"]).out,
      head: run("git", ["-C", root, "rev-parse", "--short", "HEAD"]).out,
      dirty: run("git", ["-C", root, "status", "--porcelain", "--untracked-files=no"])
        .out.split("\n")
        .filter(Boolean),
    },
    services,
    symphony,
    boundaryGate: { ok: gate.ok, detail: gate.out.split("\n").at(-1) },
    journalInvariants: { ok: invariants.ok, detail: invariants.out.split("\n").at(-1) },
    dashboard: { page, render: renderResult, head },
    metrics: metrics.ok ? JSON.parse(metrics.out) : { error: metrics.out },
  };
}

/** Every failing check, in Japanese. Empty means healthy. */
export function problems(s) {
  const out = [];
  for (const [unit, st] of Object.entries(s.services))
    if (st !== "active") out.push(`${unit} が ${st}`);
  if (!s.boundaryGate.ok) out.push("境界ゲートの記録が現在の入力と一致しない");
  if (!s.journalInvariants.ok) out.push("journal 不変条件が成立しない");
  const instances = Object.entries(s.symphony);
  if (!instances.length) out.push("有効な Symphony インスタンスが設定にない");
  for (const [name, state] of instances)
    if (state === "unreachable") out.push(`Symphony ${name} の状態 API に到達できない`);
  if (s.git.dirty.length) out.push(`追跡ファイルに未コミットの変更 ${s.git.dirty.length} 件`);
  if (s.dashboard) {
    if (s.dashboard.page === "unreachable") out.push("ダッシュボード（8090）に到達できない");
    else if (!s.dashboard.page.ok)
      out.push(
        `ダッシュボードのページが 5 分以上更新されていない（最終 ${s.dashboard.page.renderedAt}）`,
      );
    if (s.dashboard.render !== "success")
      out.push(
        `ダッシュボードの描画が失敗している（Result=${s.dashboard.render}、前のページを配信中）`,
      );
  }
  if (s.metrics.error) out.push("指標を算出できない");
  else if (s.metrics.mergedWithoutMatchingPassedVerdict?.length)
    out.push(
      `合格判定のない head のマージ: ${s.metrics.mergedWithoutMatchingPassedVerdict.join(", ")}`,
    );
  return out;
}

/** Human-readable summary (Japanese labels, raw identifiers). */
export function render(s) {
  const found = problems(s);
  const m = s.metrics;
  return [
    `時刻 ${s.at} / boot ${s.bootId}`,
    `git ${s.git.branch} @ ${s.git.head}`,
    `サービス ${Object.entries(s.services)
      .map(([u, st]) => `${u}=${st}`)
      .join(" ")}`,
    ...Object.entries(s.symphony).map(
      ([name, st]) =>
        `Symphony ${name} ${st === "unreachable" ? "unreachable" : `running=[${st.running.join(", ")}] retrying=${st.counts?.retrying ?? "?"} blocked=${st.counts?.blocked ?? "?"}`}`,
    ),
    `境界ゲート ${s.boundaryGate.ok ? "ok" : "NG"}: ${s.boundaryGate.detail}`,
    `journal 不変条件 ${s.journalInvariants.ok ? "ok" : "NG"}: ${s.journalInvariants.detail}`,
    ...(s.dashboard
      ? [
          `ダッシュボード ${s.dashboard.page !== "unreachable" && s.dashboard.page.ok && s.dashboard.render === "success" ? "ok" : "NG"}: ${s.dashboard.page === "unreachable" ? "到達できない" : `描画 ${s.dashboard.page.renderedAt}`} / 直近の描画 ${s.dashboard.render} / 版 ${s.dashboard.head ?? "—"}`,
        ]
      : []),
    m.error
      ? `指標 取得失敗: ${m.error}`
      : `指標 管理タスク ${m.managedTasks} / confirmed マージ ${m.mergedTasks} / 自律完了 ${m.autonomouslyMergedTasks}（${m.autonomousCompletionRate}）/ 検証失敗からの自律復旧 ${m.autonomouslyRecoveredAfterFailedVerification}/${m.tasksWithFailedVerification} / 人間の介入 ${m.humanInterventions}`,
    found.length ? `問題: ${found.join("、")}` : "問題: なし",
  ].join("\n");
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const s = await collect();
  console.log(process.argv.includes("--json") ? JSON.stringify(s, null, 2) : render(s));
  if (problems(s).length) process.exitCode = 1;
}

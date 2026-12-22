// Prints the actual AXIOM state a new session needs before resuming work (read-only).
//   node scripts/axiom-status.mjs [--json]
// Each check runs independently; a failing check is reported, never hidden.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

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

export function collect() {
  const services = Object.fromEntries(
    ["axiom-watcher", "axiom-symphonies", "axiom-gitlab", "axiom-boundary-gate.timer"].map(
      (unit) => [unit, run("systemctl", ["--user", "is-active", unit]).out],
    ),
  );
  const state = run("curl", ["-s", "-m", "5", "127.0.0.1:4105/api/v1/state"]);
  let symphony = "unreachable";
  try {
    const s = JSON.parse(state.out);
    symphony = { counts: s.counts, running: s.running.map((r) => r.issue_identifier) };
  } catch {}
  const gate = run("node", [
    `${root}/scripts/codex-boundary/gate.mjs`,
    "--check-only",
    `${root}/symphonies/axiom-lab/elixir/WORKFLOW.md`,
  ]);
  const invariants = run("node", [
    `${root}/watcher/scripts/check-journal-invariants.ts`,
    `${root}/data/watcher/watcher.db`,
  ]);
  const metrics = run("node", [`${root}/scripts/metrics/journal-metrics.mjs`]);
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
    metrics: metrics.ok ? JSON.parse(metrics.out) : { error: metrics.out },
  };
}

/** Human-readable summary (Japanese labels, raw identifiers). */
export function render(s) {
  const problems = [];
  for (const [unit, st] of Object.entries(s.services))
    if (st !== "active") problems.push(`${unit} が ${st}`);
  if (!s.boundaryGate.ok) problems.push("境界ゲートの記録が現在の入力と一致しない");
  if (!s.journalInvariants.ok) problems.push("journal 不変条件が成立しない");
  if (s.symphony === "unreachable") problems.push("Symphony の状態 API に到達できない");
  if (s.git.dirty.length) problems.push(`追跡ファイルに未コミットの変更 ${s.git.dirty.length} 件`);
  const m = s.metrics;
  return [
    `時刻 ${s.at} / boot ${s.bootId}`,
    `git ${s.git.branch} @ ${s.git.head}`,
    `サービス ${Object.entries(s.services)
      .map(([u, st]) => `${u}=${st}`)
      .join(" ")}`,
    `Symphony ${s.symphony === "unreachable" ? "unreachable" : `running=[${s.symphony.running.join(", ")}]`}`,
    `境界ゲート ${s.boundaryGate.ok ? "ok" : "NG"}: ${s.boundaryGate.detail}`,
    `journal 不変条件 ${s.journalInvariants.ok ? "ok" : "NG"}: ${s.journalInvariants.detail}`,
    m.error
      ? `指標 取得失敗: ${m.error}`
      : `指標 管理タスク ${m.managedTasks} / マージ ${m.mergedTasks}（自律完了率 ${m.autonomousCompletionRate}）/ 検証失敗からの復旧 ${m.recoveredAfterFailedVerification}/${m.tasksWithFailedVerification} / 人間の介入 ${m.humanInterventions}`,
    problems.length ? `問題: ${problems.join("、")}` : "問題: なし",
  ].join("\n");
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const s = collect();
  console.log(process.argv.includes("--json") ? JSON.stringify(s, null, 2) : render(s));
}

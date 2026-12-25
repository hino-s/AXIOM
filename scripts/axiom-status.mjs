// Prints the actual AXIOM state a new session needs before resuming work.
//   node scripts/axiom-status.mjs [--json]
// Each check runs independently; a failing check is reported, never hidden. Read-only except that
// the CLI records the units' restart counters (NRestarts) in ~/.config/axiom/state/unit-restarts.json
// so the next run can report a rise.
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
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

// Long-running units with StartLimitIntervalSec=30min / StartLimitBurst=5 (H2). systemd gives up on
// such a unit after the 5th start in the window and leaves it `failed`; nothing restarts it again.
export const healthUnits = [
  "axiom-watcher.service",
  "axiom-symphonies.service",
  "axiom-dashboard-vm.service",
  "axiom-gitlab.service",
];
const unitProperties = "Id,LoadState,ActiveState,SubState,Result,NRestarts,ActiveEnterTimestamp";
const defaultBaselineFile = `${process.env.HOME}/.config/axiom/state/unit-restarts.json`;

/** Parses `systemctl show <unit>... -p ...`: one block per unit, blank line between blocks. */
export function parseUnitShow(out) {
  return out
    .split(/\n\s*\n/)
    .filter((block) => block.trim())
    .map((block) => {
      const p = Object.fromEntries(
        block
          .split("\n")
          .filter((line) => line.includes("="))
          .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]),
      );
      return {
        id: p.Id,
        load: p.LoadState,
        active: p.ActiveState,
        sub: p.SubState,
        result: p.Result,
        nRestarts: /^\d+$/.test(p.NRestarts ?? "") ? Number(p.NRestarts) : null,
        activeEnter: p.ActiveEnterTimestamp || null,
      };
    });
}

const readBaselineFile = (file) => {
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
};

// Baseline entry: { nRestarts, activeEnter }; a bare number is the first format (NRestarts only).
const baselineEntry = (entry) =>
  Number.isInteger(entry)
    ? { nRestarts: entry, activeEnter: null }
    : {
        nRestarts: Number.isInteger(entry?.nRestarts) ? entry.nRestarts : null,
        activeEnter: typeof entry?.activeEnter === "string" ? entry.activeEnter : null,
      };

/**
 * State of the H2 units, each with the NRestarts and ActiveEnterTimestamp recorded by the previous CLI
 * run (`previousNRestarts` / `previousActiveEnter`, null when unknown). `exec` and the baseline source
 * are injectable for tests.
 */
export function collectUnits({
  exec = run,
  baselineFile = defaultBaselineFile,
  readBaseline = () => readBaselineFile(baselineFile),
} = {}) {
  const shown = exec("systemctl", ["--user", "show", ...healthUnits, "-p", unitProperties]);
  if (!shown.ok) return { error: shown.out };
  const parsed = parseUnitShow(shown.out);
  const baseline = readBaseline();
  return {
    units: Object.fromEntries(
      healthUnits.map((id) => {
        const found = parsed.find((u) => u.id === id);
        const state = found
          ? {
              load: found.load,
              active: found.active,
              sub: found.sub,
              result: found.result,
              nRestarts: found.nRestarts,
              activeEnter: found.activeEnter,
            }
          : {
              load: "missing",
              active: "unknown",
              sub: "unknown",
              result: "unknown",
              nRestarts: null,
              activeEnter: null,
            };
        const previous = baselineEntry(baseline[id]);
        return [
          id,
          {
            ...state,
            previousNRestarts: previous.nRestarts,
            previousActiveEnter: previous.activeEnter,
          },
        ];
      }),
    ),
  };
}

/** Saves the current NRestarts / ActiveEnterTimestamp as the next run's baseline (CLI only; atomic, 0600). */
export function recordRestartBaseline(units, file = defaultBaselineFile) {
  if (!units || units.error) return;
  const counters = Object.fromEntries(
    Object.entries(units)
      .filter(([, u]) => Number.isInteger(u.nRestarts))
      .map(([id, u]) => [id, { nRestarts: u.nRestarts, activeEnter: u.activeEnter ?? null }]),
  );
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(counters, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, file);
}

function unitProblems(units) {
  if (!units) return [];
  if (units.error) return ["ユニット状態（systemctl show）を取得できない"];
  const out = [];
  for (const [id, u] of Object.entries(units)) {
    const recover = `復旧: systemctl --user reset-failed ${id} && systemctl --user start ${id}`;
    if (u.load !== "loaded") out.push(`${id} が読み込まれていない（LoadState=${u.load}）`);
    else if (u.active === "failed")
      out.push(
        u.result === "start-limit-hit"
          ? `${id} が起動回数制限で停止している（Result=start-limit-hit、NRestarts=${u.nRestarts}）。${recover}`
          : // A limit hit inside the automatic restart loop keeps the last exit result (systemd 252).
            `${id} が failed（Result=${u.result}、NRestarts=${u.nRestarts}、起動回数制限の可能性あり）。${recover}`,
      );
    const n = u.nRestarts;
    const p = u.previousNRestarts;
    if (Number.isInteger(n) && Number.isInteger(p)) {
      if (n > p) out.push(`${id} の自動再起動が前回の確認から増えた（NRestarts ${p} → ${n}）`);
      // A manual restart or reset-failed zeroes NRestarts, so a lower (or equal, with a new start time)
      // value above 0 means automatic restarts happened after that reset.
      else if (
        n > 0 &&
        (n < p ||
          (u.previousActiveEnter && u.activeEnter && u.activeEnter !== u.previousActiveEnter))
      )
        out.push(
          `${id} はカウンタのリセット（手動再起動または reset-failed）の後に自動再起動している（NRestarts 前回 ${p} → 今回 ${n}）`,
        );
    }
  }
  return out;
}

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
  const unitState = collectUnits();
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
    units: unitState.units ?? { error: unitState.error },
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
  // A failed H2 unit gets its own, more specific problem (with the recovery command) below.
  for (const [unit, st] of Object.entries(s.services))
    if (st !== "active" && !(st === "failed" && s.units?.[`${unit}.service`]?.active === "failed"))
      out.push(`${unit} が ${st}`);
  out.push(...unitProblems(s.units));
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
    ...(s.units
      ? [
          s.units.error
            ? `ユニット 取得失敗: ${s.units.error}`
            : `ユニット ${Object.entries(s.units)
                .map(
                  ([id, u]) =>
                    `${id}=${u.active}/${u.result} 再起動${u.nRestarts ?? "?"}${Number.isInteger(u.previousNRestarts) && u.previousNRestarts !== u.nRestarts ? `（前回${u.previousNRestarts}）` : ""}`,
                )
                .join(" ")}`,
        ]
      : []),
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
  // Advance the restart baseline only after the rise was printed (the collect function itself never writes).
  if (!s.units?.error) {
    try {
      recordRestartBaseline(s.units);
    } catch (error) {
      console.error(`再起動回数の記録に失敗: ${error.message}`);
      process.exitCode = 1;
    }
  }
}

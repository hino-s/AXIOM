// Deterministic AXIOM metrics from the Watcher journal (task_events) and the human-intervention log.
//   node scripts/metrics/journal-metrics.mjs [--db data/watcher/watcher.db] [--since <ISO>]
//        [--interventions docs/metrics/human-interventions.jsonl]
// Only journal facts and the intervention log are counted; nothing is inferred from Linear prose or
// agent reports. "Autonomous" excludes every task that needed a manual launch-slot recovery (proof
// other than `superseded`) or is named by a human-intervention entry (`tasks`). Records with
// kind "false-verdict" (`falseVerdictTasks`) only classify a failed verdict as wrong: those tasks
// leave the failed-verification and recovery counts; the records are not counted as interventions.

/** @typedef {{ id: number, task_id: string, type: string, body: string, created_at: string }} Row */
/** @typedef {{ at: string, kind?: string, actor?: "human" | "hermes", waitedMinutes?: number, tasks?: string[], falseVerdictTasks?: string[] }} Intervention */

const parse = (body) => {
  try {
    return JSON.parse(body);
  } catch {
    return undefined;
  }
};

/** Per-task facts for managed (GitLab-bound) tasks, in journal order. @param {Row[]} rows */
export function taskFacts(rows) {
  const tasks = new Map();
  for (const row of [...rows].sort((a, b) => a.id - b.id)) {
    if (row.task_id.includes(":watcher:")) continue;
    let t = tasks.get(row.task_id);
    if (!t) {
      t = {
        taskId: row.task_id,
        identifier: row.task_id.split(":").at(-1),
        requiredAt: undefined,
        firstStartedAt: undefined,
        mergedAt: undefined,
        mergedHead: undefined,
        verifications: [],
        retries: 0,
        launches: 0,
        autoLaunchRecoveries: 0,
        manualLaunchRecoveries: 0,
      };
      tasks.set(row.task_id, t);
    }
    const body = parse(row.body);
    switch (row.type) {
      case "started":
        t.firstStartedAt ??= row.created_at;
        break;
      case "gitlab_requirement":
        t.requiredAt ??= row.created_at;
        break;
      case "gitlab_verification":
        // Keep the journal row id: verdicts are ordered by it, never by attempt numbers alone
        // (a new generation restarts attempts at 1).
        if (body && (body.verification === "passed" || body.verification === "failed"))
          t.verifications.push({ eventId: row.id, verdict: body.verification, head: body.head });
        break;
      case "gitlab_merge_observed":
        if (body?.state === "confirmed" && !t.mergedAt) {
          t.mergedAt = row.created_at;
          t.mergedHead = body.mergedHead;
        }
        break;
      case "gitlab_retry_reserved":
        t.retries++;
        break;
      case "gitlab_launch_reserved":
        t.launches++;
        break;
      case "gitlab_launch_recovered":
        // `superseded` is the before_run hook's automatic release; `stopped`/`rebooted` come from the
        // operator script recover-gitlab-launch.ts.
        if (body?.holder?.proof === "superseded") t.autoLaunchRecoveries++;
        else t.manualLaunchRecoveries++;
        break;
    }
  }
  return [...tasks.values()].filter((t) => t.requiredAt);
}

const quantile = (sorted, q) =>
  sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] : null;
const round = (v, d) => (v === null ? null : Math.round(v * 10 ** d) / 10 ** d);
const ratio = (a, b) => (b ? round(a / b, 3) : null);

/**
 * @param {Row[]} rows
 * @param {{ since?: string, interventions?: Intervention[] }} [options]
 */
export function computeMetrics(rows, options = {}) {
  const since = options.since ? Date.parse(options.since) : -Infinity;
  const records = (options.interventions ?? []).filter((i) => Date.parse(i.at) >= since);
  // `false-verdict` records classify a verdict; they are not an action by anyone.
  const interventions = records.filter((i) => i.kind !== "false-verdict");
  // Entries with actor "hermes" are operator steps taken by the operating agent (e.g. starting
  // services after a reboot): they make the named tasks non-autonomous but are not human work.
  const human = interventions.filter((i) => (i.actor ?? "human") === "human");
  const touched = new Set(interventions.flatMap((i) => i.tasks ?? []));
  // Failed verdicts later shown to be wrong (a verifier or acceptance-test defect, not a candidate
  // defect): the task's failure and recovery are not evidence of recovery from a real failure.
  const falseVerdict = new Set(records.flatMap((i) => i.falseVerdictTasks ?? []));
  // A task belongs to the period in which its requirement was recorded.
  const facts = taskFacts(rows).filter((t) => Date.parse(t.requiredAt) >= since);
  const autonomous = (t) => t.manualLaunchRecoveries === 0 && !touched.has(t.identifier);
  const merged = facts.filter((t) => t.mergedAt);
  const withFailure = facts.filter(
    (t) => !falseVerdict.has(t.identifier) && t.verifications.some((v) => v.verdict === "failed"),
  );
  const recovered = withFailure.filter((t) => {
    const lastFail = Math.max(
      ...t.verifications.filter((v) => v.verdict === "failed").map((v) => v.eventId),
    );
    return (
      t.mergedAt && t.verifications.some((v) => v.verdict === "passed" && v.eventId > lastFail)
    );
  });
  // Merges the gate observed whose head no passed verdict covers. Merges outside the gate (e.g. an
  // admin merge) produce no confirmed observation and are not visible here.
  const mergeHeadMismatch = merged.filter(
    (t) => !t.verifications.some((v) => v.verdict === "passed" && v.head === t.mergedHead),
  );
  const leads = merged
    .filter((t) => t.firstStartedAt)
    .map((t) => (Date.parse(t.mergedAt) - Date.parse(t.firstStartedAt)) / 60000)
    .sort((a, b) => a - b);
  return {
    since: options.since ?? null,
    managedTasks: facts.length,
    mergedTasks: merged.length,
    confirmedMergeRate: ratio(merged.length, facts.length),
    autonomouslyMergedTasks: merged.filter(autonomous).length,
    autonomousCompletionRate: ratio(merged.filter(autonomous).length, facts.length),
    tasksWithFailedVerification: withFailure.length,
    recoveredAfterFailedVerification: recovered.length,
    autonomouslyRecoveredAfterFailedVerification: recovered.filter(autonomous).length,
    verificationRecoveryRate: ratio(recovered.filter(autonomous).length, withFailure.length),
    verifications: facts.reduce((n, t) => n + t.verifications.length, 0),
    retries: facts.reduce((n, t) => n + t.retries, 0),
    launches: facts.reduce((n, t) => n + t.launches, 0),
    autoLaunchSlotRecoveries: facts.reduce((n, t) => n + t.autoLaunchRecoveries, 0),
    manualLaunchSlotRecoveries: facts.reduce((n, t) => n + t.manualLaunchRecoveries, 0),
    leadTimeMinutes: {
      median: round(quantile(leads, 0.5), 1),
      p90: round(quantile(leads, 0.9), 1),
    },
    mergedWithoutMatchingPassedVerdict: mergeHeadMismatch.map((t) => t.taskId),
    falseVerdictTasks: facts.filter((t) => falseVerdict.has(t.identifier)).map((t) => t.identifier),
    humanInterventions: human.length,
    humanWaitMinutes: human.reduce((n, i) => n + (i.waitedMinutes ?? 0), 0),
    // Entries without waitedMinutes are not counted as zero wait: they are reported separately.
    humanWaitUnrecorded: human.filter((i) => typeof i.waitedMinutes !== "number").length,
    operatorAgentSteps: interventions.length - human.length,
    notMeasured: [
      "token consumption (Symphony totals reset on restart)",
      "wrong passes on non-matching code (needs re-verification or mutation testing)",
      "merges outside the gate (needs lab main first-parent history vs passed heads)",
    ],
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const { createRequire } = await import("node:module");
  const { existsSync, readFileSync } = await import("node:fs");
  const { resolve } = await import("node:path");
  const arg = (name, fallback) => {
    const i = process.argv.indexOf(name);
    return i > 0 ? process.argv[i + 1] : fallback;
  };
  const root = resolve(import.meta.dirname, "../..");
  const Database = createRequire(`${root}/watcher/package.json`)("better-sqlite3");
  const db = new Database(resolve(arg("--db", `${root}/data/watcher/watcher.db`)), {
    readonly: true,
    fileMustExist: true,
  });
  const rows = db.prepare("select id, task_id, type, body, created_at from task_events").all();
  const file = resolve(arg("--interventions", `${root}/docs/metrics/human-interventions.jsonl`));
  const interventions = existsSync(file)
    ? readFileSync(file, "utf8")
        .split("\n")
        .filter((l) => l.trim())
        .map((l) => JSON.parse(l))
    : [];
  console.log(
    JSON.stringify(computeMetrics(rows, { since: arg("--since"), interventions }), null, 2),
  );
}

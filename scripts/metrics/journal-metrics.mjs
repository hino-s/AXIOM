// Deterministic AXIOM metrics from the Watcher journal (task_events) and the human-intervention log.
//   node scripts/metrics/journal-metrics.mjs [--db data/watcher/watcher.db] [--since <ISO>]
//        [--interventions docs/metrics/human-interventions.jsonl] [--json]
// Only journal facts are counted; nothing is inferred from Linear prose or agent reports.

/** @typedef {{ id: number, task_id: string, type: string, body: string, created_at: string }} Row */

const parse = (body) => {
  try {
    return JSON.parse(body);
  } catch {
    return undefined;
  }
};

/** Per-task facts for managed (GitLab-bound) tasks. @param {Row[]} rows */
export function taskFacts(rows) {
  const tasks = new Map();
  for (const row of [...rows].sort((a, b) => a.id - b.id)) {
    if (row.task_id.includes(":watcher:")) continue;
    let t = tasks.get(row.task_id);
    if (!t) {
      t = {
        taskId: row.task_id,
        managed: false,
        firstStartedAt: undefined,
        mergedAt: undefined,
        mergedHead: undefined,
        verifications: [],
        retries: 0,
        launches: 0,
        launchRecoveries: 0,
      };
      tasks.set(row.task_id, t);
    }
    const body = parse(row.body);
    switch (row.type) {
      case "started":
        t.firstStartedAt ??= row.created_at;
        break;
      case "gitlab_requirement":
        t.managed = true;
        break;
      case "gitlab_verification":
        if (body && typeof body.verification === "string")
          t.verifications.push({
            attempt: body.attempt,
            verdict: body.verification,
            head: body.head,
          });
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
        t.launchRecoveries++;
        break;
    }
  }
  return [...tasks.values()].filter((t) => t.managed);
}

const quantile = (sorted, q) =>
  sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] : null;

/**
 * @param {Row[]} rows
 * @param {{ since?: string, interventions?: { at: string, waitedMinutes?: number }[] }} [options]
 */
export function computeMetrics(rows, options = {}) {
  const since = options.since ? Date.parse(options.since) : -Infinity;
  const facts = taskFacts(rows).filter(
    (t) => t.firstStartedAt === undefined || Date.parse(t.firstStartedAt) >= since,
  );
  const merged = facts.filter((t) => t.mergedAt);
  const withFailure = facts.filter((t) => t.verifications.some((v) => v.verdict === "failed"));
  const recovered = withFailure.filter((t) => {
    const lastFail = Math.max(
      ...t.verifications.filter((v) => v.verdict === "failed").map((v) => v.attempt ?? 0),
    );
    return (
      t.verifications.some((v) => v.verdict === "passed" && (v.attempt ?? 0) > lastFail) &&
      t.mergedAt
    );
  });
  // A passed verdict that was not merged, or a merged head other than the passed head, is suspect.
  const mergeHeadMismatch = merged.filter(
    (t) => !t.verifications.some((v) => v.verdict === "passed" && v.head === t.mergedHead),
  );
  const leads = merged
    .filter((t) => t.firstStartedAt)
    .map((t) => (Date.parse(t.mergedAt) - Date.parse(t.firstStartedAt)) / 60000)
    .sort((a, b) => a - b);
  const interventions = (options.interventions ?? []).filter((i) => Date.parse(i.at) >= since);
  const ratio = (a, b) => (b ? Math.round((a / b) * 1000) / 1000 : null);
  return {
    since: options.since ?? null,
    managedTasks: facts.length,
    mergedTasks: merged.length,
    autonomousCompletionRate: ratio(merged.length, facts.length),
    tasksWithFailedVerification: withFailure.length,
    recoveredAfterFailedVerification: recovered.length,
    verificationRecoveryRate: ratio(recovered.length, withFailure.length),
    verifications: facts.reduce((n, t) => n + t.verifications.length, 0),
    retries: facts.reduce((n, t) => n + t.retries, 0),
    launches: facts.reduce((n, t) => n + t.launches, 0),
    launchSlotRecoveries: facts.reduce((n, t) => n + t.launchRecoveries, 0),
    leadTimeMinutes: {
      median: quantile(leads, 0.5) && Math.round(quantile(leads, 0.5) * 10) / 10,
      p90: quantile(leads, 0.9) && Math.round(quantile(leads, 0.9) * 10) / 10,
    },
    mergedWithoutMatchingPassedVerdict: mergeHeadMismatch.map((t) => t.taskId),
    humanInterventions: interventions.length,
    humanWaitMinutes: interventions.reduce((n, i) => n + (i.waitedMinutes ?? 0), 0),
    // Entries without waitedMinutes are not counted as zero wait: they are reported separately.
    humanWaitUnrecorded: interventions.filter((i) => typeof i.waitedMinutes !== "number").length,
    notMeasured: ["token consumption (Symphony totals reset on restart)"],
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
  const metrics = computeMetrics(rows, { since: arg("--since"), interventions });
  console.log(JSON.stringify(metrics, null, 2));
}

// Builds the AXIOM dashboard snapshot (the JSON the dashboard's parseSnapshot accepts) from trusted
// sources only: journal metrics, the status checks and the Watcher's task table. Aggregates and
// identifiers only; no tokens, paths or log text.
//   node scripts/dashboard/snapshot.mjs [--out <file>] [--limit 30]

const serviceStates = new Set(["active", "inactive", "failed", "activating", "deactivating"]);

/**
 * @param {{
 *   metrics: Record<string, any>,
 *   services: Record<string, string>,
 *   boundaryGateOk: boolean,
 *   tasks: { identifier: string, title: string, linearStateType: string | null, mergedHead?: string }[],
 *   now: Date,
 *   limit?: number,
 * }} input
 */
export function buildSnapshot({ metrics, services, boundaryGateOk, tasks, now, limit = 30 }) {
  const number = (id) => Number(/-(\d+)$/.exec(id)?.[1] ?? 0);
  return {
    generatedAt: now.toISOString(),
    metrics: {
      managedTasks: metrics.managedTasks,
      mergedTasks: metrics.mergedTasks,
      autonomousCompletionRate: metrics.autonomousCompletionRate,
      tasksWithFailedVerification: metrics.tasksWithFailedVerification,
      // Autonomous recoveries only, matching the dashboard label "検証失敗からの復旧".
      recoveredAfterFailedVerification: metrics.autonomouslyRecoveredAfterFailedVerification,
      verificationRecoveryRate: metrics.verificationRecoveryRate,
      retries: metrics.retries,
      launchSlotRecoveries: metrics.autoLaunchSlotRecoveries,
      leadTimeMinutes: { median: metrics.leadTimeMinutes.median, p90: metrics.leadTimeMinutes.p90 },
      humanInterventions: metrics.humanInterventions,
    },
    services: Object.entries(services).map(([name, state]) => ({
      name,
      state: serviceStates.has(state) ? state : "unknown",
    })),
    boundaryGateOk,
    tasks: tasks
      .filter((t) => /^[A-Z]+-\d+$/.test(t.identifier))
      .sort((a, b) => number(b.identifier) - number(a.identifier))
      .slice(0, limit)
      .map((t) => ({
        identifier: t.identifier,
        title: t.title,
        state: t.mergedHead ? "merged" : (t.linearStateType ?? "unknown"),
        mergedHead: t.mergedHead && /^[0-9a-f]{40}$/.test(t.mergedHead) ? t.mergedHead : null,
      })),
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const { createRequire } = await import("node:module");
  const { writeFileSync } = await import("node:fs");
  const { resolve } = await import("node:path");
  const { collect } = await import("../axiom-status.mjs");
  const arg = (name, fallback) => {
    const i = process.argv.indexOf(name);
    return i > 0 ? process.argv[i + 1] : fallback;
  };
  const root = resolve(import.meta.dirname, "../..");
  const status = collect();
  if (status.metrics.error) throw new Error("metrics unavailable");
  const Database = createRequire(`${root}/watcher/package.json`)("better-sqlite3");
  const db = new Database(`${root}/data/watcher/watcher.db`, {
    readonly: true,
    fileMustExist: true,
  });
  const merged = new Map();
  for (const row of db
    .prepare(
      "select task_id, body from task_events where type = 'gitlab_merge_observed' order by id",
    )
    .all()) {
    try {
      const body = JSON.parse(row.body);
      if (body.state === "confirmed" && !merged.has(row.task_id))
        merged.set(row.task_id, body.mergedHead);
    } catch {}
  }
  const tasks = db
    .prepare("select id, issue_identifier, title, linear_state_type from tasks")
    .all()
    .map((t) => ({
      identifier: t.issue_identifier,
      title: t.title,
      linearStateType: t.linear_state_type,
      mergedHead: merged.get(t.id),
    }));
  const snapshot = buildSnapshot({
    metrics: status.metrics,
    services: status.services,
    boundaryGateOk: status.boundaryGate.ok,
    tasks,
    now: new Date(),
    limit: Number(arg("--limit", "30")),
  });
  const out = arg("--out");
  if (out) writeFileSync(out, JSON.stringify(snapshot, null, 2) + "\n");
  else console.log(JSON.stringify(snapshot, null, 2));
}

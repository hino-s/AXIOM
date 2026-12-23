// Builds the AXIOM dashboard snapshot, version 2 (Experiment 11), from trusted sources only: the
// Watcher journal (read-only), verification evidence files, the Symphony state APIs, the
// human-interventions log and the status checks. Everything that needs a judgement (the stage a
// task is in, whether it merged, its verdicts) is decided here; the dashboard code only renders.
// Identifiers, titles, times, short SHAs' full forms and counts only: no tokens, paths or log text.
//   node scripts/dashboard/snapshot-v2.mjs [--out <file>]

export const SNAPSHOT_VERSION = 2;
export const serviceStates = [
  "active",
  "inactive",
  "failed",
  "activating",
  "deactivating",
  "unknown",
];
export const stages = ["implement", "verify", "gate", "merge"];
export const eventKinds = {
  started: "started",
  ended: "implemented",
  gitlab_verification_dispatched: "verification-started",
  gitlab_candidate_rebased: "rebased",
  gitlab_launch_recovered: "slot-recovered",
  gitlab_retry_dispatched: "retry",
  host_boot: "host-boot",
};
const sha40 = (value) => (typeof value === "string" && /^[0-9a-f]{40}$/.test(value) ? value : null);
const json = (text) => {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
};
const identifierOf = (taskId) => {
  const id = String(taskId).split(":").at(-1);
  return /^[A-Z]+-\d+$/.test(id) ? id : null;
};
const iso = (value) => new Date(value).toISOString();

/**
 * @param {{
 *   tasks: { id: string, issue_identifier: string, title: string, linear_state_type: string | null }[],
 *   events: { id: number, task_id: string, type: string, created_at: string, body: string | null }[],
 *   evidence: Record<string, any>,
 *   instances: { name: string, label: string, projectId: number, projectPath: string, state: any }[],
 *   interventions: any[],
 *   services: Record<string, string>,
 *   boundaryGateOk: boolean,
 *   limits: { id: string, text: string }[],
 *   now: Date,
 *   eventLimit?: number,
 *   taskLimit?: number,
 * }} input
 */
export function buildSnapshotV2(input) {
  const {
    tasks,
    events,
    evidence,
    instances,
    interventions,
    services,
    boundaryGateOk,
    limits,
    now,
  } = input;
  const byTask = new Map();
  for (const e of [...events].sort((a, b) => a.id - b.id)) {
    if (!byTask.has(e.task_id)) byTask.set(e.task_id, []);
    byTask.get(e.task_id).push(e);
  }

  const taskEntries = [];
  // "<instance>:<identifier>" of every ticket a Symphony instance reports as running right now.
  const runningNow = new Set(
    instances.flatMap((inst) =>
      (Array.isArray(inst.state?.running) ? inst.state.running : [])
        .map((r) => r?.issue_identifier)
        .filter((id) => typeof id === "string" && /^[A-Z]+-\d+$/.test(id))
        .map((id) => `${inst.name}:${id}`),
    ),
  );
  for (const t of tasks) {
    const identifier = identifierOf(t.id);
    const instance = String(t.id).split(":")[0];
    const ev = byTask.get(t.id) ?? [];
    const started = ev.find((e) => e.type === "started");
    if (!identifier || !started || !instances.some((i) => i.name === instance)) continue;
    const verifications = ev
      .filter((e) => e.type === "gitlab_verification")
      .map((e) => ({ at: iso(e.created_at), passed: json(e.body)?.verification === "passed" }));
    const mergeEvent = ev.find(
      (e) => e.type === "gitlab_merge_observed" && json(e.body)?.state === "confirmed",
    );
    const attempts = Object.entries(evidence)
      .filter(([key]) => key.startsWith(`${identifier}-g`))
      .sort(([a], [b]) => a.localeCompare(b, "en", { numeric: true }))
      .map(([, e]) => e);
    const passedAttempt = attempts
      .filter((e) => e?.gate?.evidence?.verification === "passed")
      .at(-1);
    const acceptance =
      passedAttempt?.report?.protectedAcceptance ?? attempts.at(-1)?.report?.protectedAcceptance;
    const merged = Boolean(mergeEvent);
    // Active: Symphony is running it now (authoritative), or Linear still has it in Todo/In Progress
    // (Symphony runs tickets while Linear says Todo, and moves them to In Review at the end).
    const active =
      !merged &&
      (runningNow.has(`${instance}:${identifier}`) ||
        t.linear_state_type === "started" ||
        t.linear_state_type === "unstarted");
    taskEntries.push({
      identifier,
      title: String(t.title).slice(0, 200),
      instance,
      state: merged ? "merged" : active ? "running" : "halted",
      startedAt: iso(started.created_at),
      implementedAt: ev.find((e) => e.type === "ended")
        ? iso(ev.find((e) => e.type === "ended").created_at)
        : null,
      mergedAt: mergeEvent ? iso(mergeEvent.created_at) : null,
      verifications,
      attempts: Math.max(attempts.length, verifications.length),
      acceptance: Array.isArray(acceptance)
        ? { passed: acceptance.filter((v) => v === true).length, total: acceptance.length }
        : null,
      regressionPassed:
        typeof passedAttempt?.report?.regressionTestsPassed === "boolean"
          ? passedAttempt.report.regressionTestsPassed
          : null,
      verifiedSha: sha40(passedAttempt?.head),
      mergedSha: sha40(json(mergeEvent?.body ?? "")?.mergedHead),
      stage: active ? stageOf(ev) : null,
      stageSince: active ? stageSince(ev) : null,
      evidence: attempts.slice(-5).map(evidenceOf),
    });
  }
  taskEntries.sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt));

  const instanceEntries = instances.map((inst) => ({
    name: inst.name,
    label: inst.label,
    project: { id: inst.projectId, path: inst.projectPath },
    reachable: Boolean(inst.state),
    codexTokens: Number.isSafeInteger(inst.state?.codex_totals?.total_tokens)
      ? inst.state.codex_totals.total_tokens
      : 0,
    running: taskEntries
      .filter((t) => t.instance === inst.name && t.state === "running")
      .map((t) => ({
        identifier: t.identifier,
        title: t.title,
        stage: t.stage,
        since: t.stageSince,
        retry: t.stage === "implement" && t.verifications.some((v) => !v.passed),
      })),
  }));

  const eventEntries = events
    .map((e) => {
      const identifier = identifierOf(e.task_id);
      let kind = eventKinds[e.type];
      if (e.type === "gitlab_verification")
        kind =
          json(e.body)?.verification === "passed" ? "verification-passed" : "verification-failed";
      if (e.type === "gitlab_merge_observed")
        kind = json(e.body)?.state === "confirmed" ? "merged" : undefined;
      return kind ? { at: iso(e.created_at), identifier, kind } : null;
    })
    .filter(Boolean)
    .sort((a, b) => Date.parse(b.at) - Date.parse(a.at))
    .slice(0, input.eventLimit ?? 30);

  return {
    version: SNAPSHOT_VERSION,
    generatedAt: now.toISOString(),
    services: Object.entries(services).map(([name, state]) => ({
      name,
      state: serviceStates.includes(state) ? state : "unknown",
    })),
    boundaryGateOk: boundaryGateOk === true,
    instances: instanceEntries,
    // Evidence only for the newest 20 tasks: bounds the snapshot (case names are candidate-reported).
    tasks: taskEntries
      .slice(0, input.taskLimit ?? 60)
      .map((task, i) => (i < (input.evidenceTaskLimit ?? 20) ? task : { ...task, evidence: [] })),
    events: eventEntries,
    interventions: interventions
      .filter((v) => v && typeof v.at === "string" && typeof v.kind === "string")
      .map((v) => ({
        at: iso(v.at),
        actor: v.actor === "hermes" ? "hermes" : "human",
        kind: v.kind,
        tasks: (v.tasks ?? v.falseVerdictTasks ?? []).filter((id) => /^[A-Z]+-\d+$/.test(id)),
      }))
      .sort((a, b) => Date.parse(b.at) - Date.parse(a.at)),
    limits: limits.map(({ id, text }) => ({ id: String(id), text: String(text) })),
  };
}

// One verification attempt as recorded by the verifier and gate (evidence file), structured fields
// only: verdict, versions, times, MR/project/policy, exit results, hashes of the verified files and
// the gate's landing. Acceptance case names are NOT trusted: run-node-policy parses them from the
// acceptance run's output, which candidate code shares (F4), so they are bounded, shown as reported
// and never used for a decision. The verifier's observed output is left out entirely.
const token = (value) =>
  typeof value === "string" && /^[a-z][a-z0-9-]{0,39}$/.test(value) ? value : null;
const policyId = (value) =>
  typeof value === "string" && /^[a-z0-9][a-z0-9.-]{0,79}$/.test(value) ? value : null;
const bool = (value) => (typeof value === "boolean" ? value : null);
const count = (value) => (Number.isSafeInteger(value) && value >= 0 ? value : null);
const time = (value) =>
  typeof value === "string" &&
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(value) &&
  !Number.isNaN(Date.parse(value))
    ? iso(value)
    : null;
const safePath = (value) =>
  typeof value === "string" &&
  /^[A-Za-z0-9._][A-Za-z0-9._/-]{0,199}$/.test(value) &&
  !value.split("/").includes("..");
function evidenceOf(e) {
  const report = e?.report ?? {};
  const cases = Array.isArray(report.acceptanceCases)
    ? report.acceptanceCases
    : (report.protectedAcceptance ?? []).map((passed, i) => ({
        name: `受け入れテスト ${i + 1}`,
        passed,
      }));
  return {
    attempt: count(e?.attempt) ?? 0,
    policy: policyId(e?.policy),
    projectId: count(e?.gate?.evidence?.projectId),
    mrIid: count(e?.mrIid),
    head: sha40(e?.head),
    base: sha40(e?.base),
    startedAt: time(e?.startedAt),
    finishedAt: time(e?.finishedAt),
    verdict: token(e?.gate?.evidence?.verification) ?? "unknown",
    publication: token(e?.gate?.landing?.publication),
    landedHead: sha40(e?.gate?.landing?.observedHead),
    candidateTestsPassed: bool(report.candidateTestsPassed),
    regressionTestsPassed: bool(report.regressionTestsPassed),
    cases: cases
      .slice(0, 30)
      .filter((c) => c && typeof c.name === "string" && typeof c.passed === "boolean")
      .map((c) => ({ name: c.name.slice(0, 160), passed: c.passed })),
    files: Object.entries(report.blobs ?? {})
      .filter(([path, hash]) => safePath(path) && /^[0-9a-f]{64}$/.test(hash))
      .slice(0, 20)
      .map(([path, sha256]) => ({ path, sha256 })),
  };
}

// The stage of an active task from its latest journal events.
function stageOf(ev) {
  for (const e of [...ev].reverse()) {
    if (e.type === "gitlab_merge_intent") return "merge";
    if (e.type === "gitlab_verification")
      return json(e.body)?.verification === "passed" ? "gate" : "implement";
    if (e.type === "gitlab_verification_dispatched" || e.type === "ended") return "verify";
    if (e.type === "started" || e.type === "gitlab_retry_dispatched") return "implement";
  }
  return "implement";
}
function stageSince(ev) {
  const marker = [...ev]
    .reverse()
    .find((e) =>
      [
        "gitlab_merge_intent",
        "gitlab_verification",
        "ended",
        "started",
        "gitlab_retry_dispatched",
      ].includes(e.type),
    );
  return marker ? iso(marker.created_at) : null;
}

// Trusted statements of what AXIOM does not guarantee yet (shown on the dashboard).
export const limits = [
  {
    id: "F4",
    text: "AI が判定を意図的にごまかそうとした場合、テストの合格は保証になりません。AXIOM 自身の変更は、取り込む前に別のレビューで確認しています。",
  },
  {
    id: "runtime",
    text: "本番に取り込んだ AXIOM のコードは Watcher の権限で動きます。取り込む前のレビューだけが歯止めです。",
  },
  { id: "restore", text: "失敗した更新を元に戻す手順は、実環境ではまだ試していません。" },
];

export const instanceLabels = {
  "axiom-lab": "外部アプリ（lab project 1）",
  "axiom-self": "AXIOM 自身（lab project 2）",
};

if (import.meta.url === `file://${process.argv[1]}`) {
  const { createRequire } = await import("node:module");
  const { readFileSync, readdirSync, writeFileSync, renameSync } = await import("node:fs");
  const { resolve, join } = await import("node:path");
  const { collect } = await import("../axiom-status.mjs");
  const root = resolve(import.meta.dirname, "../..");
  const config = join(process.env.HOME, ".config/axiom");
  const status = await collect();
  const { default: runtime } = await import(`${root}/config.ts`).catch(() => ({ default: null }));
  const enabled = Object.entries(runtime?.instances ?? {})
    .filter(([, instance]) => instance.enabled !== false)
    .map(([name, instance]) => ({ name, port: instance.port }));
  const bindings = {
    "axiom-lab": [1, "root/trust-boundary-lab-axl-07b"],
    "axiom-self": [2, "root/trust-boundary-lab-axiom"],
  };
  const instances = [];
  for (const inst of enabled.sort((a, b) => a.name.localeCompare(b.name))) {
    let state = null;
    try {
      const response = await fetch(`http://127.0.0.1:${inst.port}/api/v1/state`, {
        signal: AbortSignal.timeout(3000),
      });
      state = response.ok ? await response.json() : null;
    } catch {}
    const [projectId, projectPath] = bindings[inst.name] ?? [0, ""];
    instances.push({
      name: inst.name,
      label: instanceLabels[inst.name] ?? inst.name,
      projectId,
      projectPath,
      state,
    });
  }
  const Database = createRequire(`${root}/watcher/package.json`)("better-sqlite3");
  const db = new Database(`${root}/data/watcher/watcher.db`, {
    readonly: true,
    fileMustExist: true,
  });
  const evidence = {};
  for (const file of readdirSync(join(config, "evidence")).filter((f) =>
    /^[A-Z]+-\d+-g\d+-a\d+\.json$/.test(f),
  )) {
    try {
      evidence[file.replace(/\.json$/, "")] = JSON.parse(
        readFileSync(join(config, "evidence", file), "utf8"),
      );
    } catch {}
  }
  const snapshot = buildSnapshotV2({
    tasks: db.prepare("select id, issue_identifier, title, linear_state_type from tasks").all(),
    events: db
      .prepare(
        "select id, task_id, type, created_at, body from task_events where type in ('started','ended','gitlab_verification_dispatched','gitlab_verification','gitlab_retry_dispatched','gitlab_merge_intent','gitlab_merge_observed','gitlab_candidate_rebased','gitlab_launch_recovered','host_boot') order by id",
      )
      .all(),
    evidence,
    instances,
    interventions: readFileSync(`${root}/docs/metrics/human-interventions.jsonl`, "utf8")
      .trim()
      .split("\n")
      .map(json),
    services: status.services ?? {},
    boundaryGateOk: status.boundaryGate?.ok === true,
    limits,
    now: new Date(),
  });
  const i = process.argv.indexOf("--out");
  if (i > 0) {
    writeFileSync(`${process.argv[i + 1]}.tmp`, JSON.stringify(snapshot) + "\n");
    renameSync(`${process.argv[i + 1]}.tmp`, process.argv[i + 1]);
  } else console.log(JSON.stringify(snapshot, null, 2));
}

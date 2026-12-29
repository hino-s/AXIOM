import assert from "node:assert/strict";
import { test } from "node:test";

import { computeMetrics, taskFacts } from "./journal-metrics.mjs";

let id = 0;
const row = (task, type, body, at) => ({
  id: ++id,
  task_id: `axiom-lab:${task}`,
  type,
  body: typeof body === "string" ? body : JSON.stringify(body),
  created_at: at,
});
const verdict = (task, attempt, verification, head, at, generation = 1) =>
  row(task, "gitlab_verification", { generation, attempt, verification, head }, at);
const merged = (task, head, at) =>
  row(task, "gitlab_merge_observed", { state: "confirmed", mergedHead: head }, at);
const recovered = (task, proof, at) =>
  row(task, "gitlab_launch_recovered", { holder: { proof } }, at);

const journal = [
  // A: first-pass success, 10 minutes.
  row("A", "started", "*Started*", "2026-12-22T00:00:00Z"),
  row("A", "gitlab_requirement", {}, "2026-12-22T00:00:01Z"),
  row("A", "gitlab_launch_reserved", [1, 1], "2026-12-22T00:00:02Z"),
  verdict("A", 1, "passed", "a1", "2026-12-22T00:09:00Z"),
  merged("A", "a1", "2026-12-22T00:10:00Z"),
  // B: failed, retried, passed and merged; one automatic slot release: an autonomous recovery.
  row("B", "started", "*Started*", "2026-12-22T01:00:00Z"),
  row("B", "gitlab_requirement", {}, "2026-12-22T01:00:01Z"),
  verdict("B", 1, "failed", "b1", "2026-12-22T01:05:00Z"),
  row("B", "gitlab_retry_reserved", [1, 2, "v"], "2026-12-22T01:05:01Z"),
  recovered("B", "superseded", "2026-12-22T01:06:00Z"),
  verdict("B", 2, "passed", "b2", "2026-12-22T01:19:00Z"),
  merged("B", "b2", "2026-12-22T01:20:00Z"),
  // C: failed and never recovered.
  row("C", "started", "*Started*", "2026-12-22T02:00:00Z"),
  row("C", "gitlab_requirement", {}, "2026-12-22T02:00:01Z"),
  verdict("C", 1, "failed", "c1", "2026-12-22T02:05:00Z"),
  // H: failed, merged only after an operator released the slot by hand: not autonomous.
  row("H", "started", "*Started*", "2026-12-22T02:30:00Z"),
  row("H", "gitlab_requirement", {}, "2026-12-22T02:30:01Z"),
  verdict("H", 1, "failed", "h1", "2026-12-22T02:35:00Z"),
  recovered("H", "stopped", "2026-12-22T02:40:00Z"),
  verdict("H", 2, "passed", "h2", "2026-12-22T02:50:00Z"),
  merged("H", "h2", "2026-12-22T02:51:00Z"),
  // D: not managed (no requirement): ignored.
  row("D", "started", "*Started*", "2026-12-22T03:00:00Z"),
  // Watcher service rows are ignored.
  {
    id: ++id,
    task_id: "axiom-lab:watcher:axiom-lab",
    type: "started",
    body: "",
    created_at: "2026-12-22T00:00:00Z",
  },
];

test("confirmed merges and autonomous completion are counted separately", () => {
  const m = computeMetrics(journal, {
    interventions: [{ at: "2026-12-22T01:00:00Z", waitedMinutes: 12 }],
  });
  assert.equal(m.managedTasks, 4);
  assert.equal(m.mergedTasks, 3);
  assert.equal(m.confirmedMergeRate, 0.75);
  assert.equal(m.autonomouslyMergedTasks, 2);
  assert.equal(m.autonomousCompletionRate, 0.5);
  assert.equal(m.tasksWithFailedVerification, 3);
  assert.equal(m.recoveredAfterFailedVerification, 2);
  assert.equal(m.autonomouslyRecoveredAfterFailedVerification, 1);
  assert.equal(m.verificationRecoveryRate, 0.333);
  assert.equal(m.retries, 1);
  assert.equal(m.autoLaunchSlotRecoveries, 1);
  assert.equal(m.manualLaunchSlotRecoveries, 1);
  assert.deepEqual(m.leadTimeMinutes, { median: 20, p90: 21 });
  assert.deepEqual(m.mergedWithoutMatchingPassedVerdict, []);
  assert.equal(m.humanInterventions, 1);
  assert.equal(m.humanWaitMinutes, 12);
  assert.equal(m.humanWaitUnrecorded, 0);
});

test("a task named by a human intervention is not autonomous; unrecorded waits are counted", () => {
  const m = computeMetrics(journal, {
    interventions: [{ at: "2026-12-22T00:00:00Z", tasks: ["A"] }],
  });
  assert.equal(m.autonomouslyMergedTasks, 1);
  assert.equal(m.humanWaitUnrecorded, 1);
});

test("a recorded false verdict is excluded from recovery but the task can still complete autonomously", () => {
  const interventions = [
    {
      at: "2026-12-22T00:00:00Z",
      actor: "hermes",
      kind: "false-verdict",
      falseVerdictTasks: ["B"],
    },
  ];
  const m = computeMetrics(journal, { interventions });
  assert.equal(m.tasksWithFailedVerification, 2);
  assert.equal(m.recoveredAfterFailedVerification, 1);
  assert.equal(m.autonomouslyRecoveredAfterFailedVerification, 0);
  assert.equal(m.autonomouslyMergedTasks, 2);
  assert.deepEqual(m.falseVerdictTasks, ["B"]);
  assert.equal(m.operatorAgentSteps, 0);
  assert.equal(m.humanInterventions, 0);
});

test("operating-agent steps make tasks non-autonomous without counting as human work", () => {
  const m = computeMetrics(journal, {
    interventions: [{ at: "2026-12-22T00:00:00Z", actor: "hermes", tasks: ["B"] }],
  });
  assert.equal(m.autonomouslyMergedTasks, 1);
  assert.equal(m.humanInterventions, 0);
  assert.equal(m.operatorAgentSteps, 1);
});

test("a merged head that no passed verdict covers is flagged", () => {
  const rows = [
    row("E", "gitlab_requirement", {}, "2026-12-22T04:00:01Z"),
    verdict("E", 1, "passed", "e1", "2026-12-22T04:05:00Z"),
    merged("E", "e2", "2026-12-22T04:06:00Z"),
  ];
  assert.deepEqual(computeMetrics(rows).mergedWithoutMatchingPassedVerdict, ["axiom-lab:E"]);
});

test("recovery is ordered by journal position, not attempt numbers (generations restart at 1)", () => {
  const passedThenFailed = [
    row("F", "gitlab_requirement", {}, "2026-12-22T05:00:00Z"),
    verdict("F", 2, "passed", "f1", "2026-12-22T05:01:00Z"),
    verdict("F", 1, "failed", "f2", "2026-12-22T05:02:00Z", 2),
    merged("F", "f1", "2026-12-22T05:03:00Z"),
  ];
  assert.equal(computeMetrics(passedThenFailed).recoveredAfterFailedVerification, 0);
  const failedThenPassedInNewGeneration = [
    row("G", "gitlab_requirement", {}, "2026-12-22T05:00:00Z"),
    verdict("G", 2, "failed", "g1", "2026-12-22T05:01:00Z"),
    verdict("G", 1, "passed", "g2", "2026-12-22T05:02:00Z", 2),
    merged("G", "g2", "2026-12-22T05:03:00Z"),
  ];
  assert.equal(computeMetrics(failedThenPassedInNewGeneration).recoveredAfterFailedVerification, 1);
});

test("--since selects tasks by their requirement time, also without a started event", () => {
  const rows = [...journal, row("Z", "gitlab_requirement", {}, "2026-12-21T00:00:00Z")];
  assert.equal(computeMetrics(rows).managedTasks, 5);
  assert.equal(computeMetrics(rows, { since: "2026-12-22T01:00:00Z" }).managedTasks, 3);
  assert.deepEqual(
    taskFacts(journal).map((t) => t.identifier),
    ["A", "B", "C", "H"],
  );
});

test("unparseable bodies and unknown verdicts are skipped, not counted", () => {
  const rows = [
    row("G", "gitlab_requirement", {}, "2026-12-22T06:00:00Z"),
    { ...row("G", "gitlab_verification", "", "2026-12-22T06:01:00Z"), body: "{not json" },
    row("G", "gitlab_verification", { verification: "error" }, "2026-12-22T06:02:00Z"),
  ];
  assert.equal(computeMetrics(rows).verifications, 0);
});

test("a conflict send-back counts once as a retry without changing completion or failure counts", () => {
  const at = "2026-12-22T00:00:03Z";
  const before = computeMetrics(journal);
  const after = computeMetrics([
    ...journal.slice(0, 3),
    row("A", "gitlab_rebase_conflict_rework", { slot: [1, 1], head: "old" }, at),
    row("A", "gitlab_retry_reserved", [1, 2, "old"], at),
    verdict("A", 2, "passed", "a1", "2026-12-22T00:09:00Z"),
    ...journal.slice(4),
  ]);
  assert.equal(after.retries, before.retries + 1);
  for (const key of [
    "humanInterventions",
    "tasksWithFailedVerification",
    "autonomouslyMergedTasks",
    "autonomousCompletionRate",
  ])
    assert.equal(after[key], before[key]);
});

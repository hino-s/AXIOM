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
const verdict = (task, attempt, verification, head, at) =>
  row(task, "gitlab_verification", { attempt, verification, head }, at);
const merged = (task, head, at) =>
  row(task, "gitlab_merge_observed", { state: "confirmed", mergedHead: head }, at);

const journal = [
  // A: first-pass success, 10 minutes.
  row("A", "started", "*Started*", "2026-12-22T00:00:00Z"),
  row("A", "gitlab_requirement", {}, "2026-12-22T00:00:01Z"),
  row("A", "gitlab_launch_reserved", [1, 1], "2026-12-22T00:00:02Z"),
  verdict("A", 1, "passed", "a1", "2026-12-22T00:09:00Z"),
  merged("A", "a1", "2026-12-22T00:10:00Z"),
  // B: failed, retried, passed and merged: a recovery.
  row("B", "started", "*Started*", "2026-12-22T01:00:00Z"),
  row("B", "gitlab_requirement", {}, "2026-12-22T01:00:01Z"),
  verdict("B", 1, "failed", "b1", "2026-12-22T01:05:00Z"),
  row("B", "gitlab_retry_reserved", [1, 2, "v"], "2026-12-22T01:05:01Z"),
  verdict("B", 2, "passed", "b2", "2026-12-22T01:19:00Z"),
  merged("B", "b2", "2026-12-22T01:20:00Z"),
  // C: failed and never recovered.
  row("C", "started", "*Started*", "2026-12-22T02:00:00Z"),
  row("C", "gitlab_requirement", {}, "2026-12-22T02:00:01Z"),
  verdict("C", 1, "failed", "c1", "2026-12-22T02:05:00Z"),
  row("C", "gitlab_launch_recovered", {}, "2026-12-22T02:06:00Z"),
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

test("counts managed tasks, completion and recovery from journal facts only", () => {
  const m = computeMetrics(journal, {
    interventions: [{ at: "2026-12-22T01:00:00Z", waitedMinutes: 12 }],
  });
  assert.equal(m.managedTasks, 3);
  assert.equal(m.mergedTasks, 2);
  assert.equal(m.autonomousCompletionRate, 0.667);
  assert.equal(m.tasksWithFailedVerification, 2);
  assert.equal(m.recoveredAfterFailedVerification, 1);
  assert.equal(m.verificationRecoveryRate, 0.5);
  assert.equal(m.retries, 1);
  assert.equal(m.launchSlotRecoveries, 1);
  assert.deepEqual(m.leadTimeMinutes, { median: 20, p90: 20 });
  assert.deepEqual(m.mergedWithoutMatchingPassedVerdict, []);
  assert.equal(m.humanInterventions, 1);
  assert.equal(m.humanWaitMinutes, 12);
  assert.equal(m.humanWaitUnrecorded, 0);
  assert.equal(
    computeMetrics(journal, { interventions: [{ at: "2026-12-22T01:00:00Z" }] })
      .humanWaitUnrecorded,
    1,
  );
});

test("a merged head that no passed verdict covers is flagged", () => {
  const rows = [
    row("E", "started", "*Started*", "2026-12-22T04:00:00Z"),
    row("E", "gitlab_requirement", {}, "2026-12-22T04:00:01Z"),
    verdict("E", 1, "passed", "e1", "2026-12-22T04:05:00Z"),
    merged("E", "e2", "2026-12-22T04:06:00Z"),
  ];
  assert.deepEqual(computeMetrics(rows).mergedWithoutMatchingPassedVerdict, ["axiom-lab:E"]);
});

test("a pass before the last failure does not count as recovery", () => {
  const rows = [
    row("F", "gitlab_requirement", {}, "2026-12-22T05:00:00Z"),
    verdict("F", 1, "passed", "f1", "2026-12-22T05:01:00Z"),
    verdict("F", 2, "failed", "f2", "2026-12-22T05:02:00Z"),
    merged("F", "f1", "2026-12-22T05:03:00Z"),
  ];
  assert.equal(computeMetrics(rows).recoveredAfterFailedVerification, 0);
});

test("--since keeps only tasks started at or after the cut-off", () => {
  const m = computeMetrics(journal, { since: "2026-12-22T01:00:00Z" });
  assert.equal(m.managedTasks, 2);
  assert.deepEqual(
    taskFacts(journal).map((t) => t.taskId),
    ["axiom-lab:A", "axiom-lab:B", "axiom-lab:C"],
  );
});

test("unparseable bodies are skipped, not counted as verdicts", () => {
  const rows = [
    row("G", "gitlab_requirement", {}, "2026-12-22T06:00:00Z"),
    { ...row("G", "gitlab_verification", "", "2026-12-22T06:01:00Z"), body: "{not json" },
  ];
  assert.equal(computeMetrics(rows).verifications, 0);
});

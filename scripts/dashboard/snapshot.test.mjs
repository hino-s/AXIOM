import assert from "node:assert/strict";
import { test } from "node:test";

import { buildSnapshot } from "./snapshot.mjs";

const metrics = {
  managedTasks: 20,
  mergedTasks: 16,
  autonomousCompletionRate: 0.65,
  tasksWithFailedVerification: 1,
  recoveredAfterFailedVerification: 2,
  autonomouslyRecoveredAfterFailedVerification: 1,
  verificationRecoveryRate: 1,
  retries: 3,
  autoLaunchSlotRecoveries: 3,
  manualLaunchSlotRecoveries: 3,
  leadTimeMinutes: { median: 6.3, p90: 39.7 },
  humanInterventions: 6,
};
const sha = "cdcffcfda620bf7174fb46ed5e6a67819bbdea83";

test("maps metrics to the dashboard contract, using autonomous recoveries and automatic slot releases", () => {
  const s = buildSnapshot({
    metrics,
    services: {},
    boundaryGateOk: true,
    tasks: [],
    now: new Date("2026-12-22T15:40:00Z"),
  });
  assert.equal(s.generatedAt, "2026-12-22T15:40:00.000Z");
  assert.equal(s.metrics.recoveredAfterFailedVerification, 1);
  assert.equal(s.metrics.launchSlotRecoveries, 3);
  assert.deepEqual(Object.keys(s.metrics).sort(), [
    "autonomousCompletionRate",
    "humanInterventions",
    "launchSlotRecoveries",
    "leadTimeMinutes",
    "managedTasks",
    "mergedTasks",
    "recoveredAfterFailedVerification",
    "retries",
    "tasksWithFailedVerification",
    "verificationRecoveryRate",
  ]);
});

test("unknown service states become 'unknown'", () => {
  const s = buildSnapshot({
    metrics,
    services: { a: "active", b: "reloading", c: "" },
    boundaryGateOk: false,
    tasks: [],
    now: new Date(),
  });
  assert.deepEqual(s.services, [
    { name: "a", state: "active" },
    { name: "b", state: "unknown" },
    { name: "c", state: "unknown" },
  ]);
  assert.equal(s.boundaryGateOk, false);
});

test("tasks: newest first, limited, merged state and full SHA only, pseudo tasks dropped", () => {
  const tasks = [
    { identifier: "AXL-9", title: "nine", linearStateType: "backlog" },
    { identifier: "AXL-33", title: "server", linearStateType: "started", mergedHead: sha },
    { identifier: "watcher:axiom-lab", title: "w", linearStateType: null },
    { identifier: "AXL-10", title: "ten", linearStateType: null, mergedHead: "short" },
  ];
  const s = buildSnapshot({
    metrics,
    services: {},
    boundaryGateOk: true,
    tasks,
    now: new Date(),
    limit: 2,
  });
  assert.deepEqual(s.tasks, [
    { identifier: "AXL-33", title: "server", state: "merged", mergedHead: sha },
    { identifier: "AXL-10", title: "ten", state: "merged", mergedHead: null },
  ]);
  const all = buildSnapshot({
    metrics,
    services: {},
    boundaryGateOk: true,
    tasks,
    now: new Date(),
  });
  assert.deepEqual(all.tasks.at(-1), {
    identifier: "AXL-9",
    title: "nine",
    state: "backlog",
    mergedHead: null,
  });
});

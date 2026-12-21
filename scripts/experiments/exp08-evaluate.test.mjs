import assert from "node:assert/strict";
import test from "node:test";
import { evaluateRun } from "./exp08-evaluate.mjs";

const merged = (id, createdAt = "2026-12-21T12:00:00Z") => ({
  id,
  type: "gitlab_merge_observed",
  body: JSON.stringify({ state: "confirmed" }),
  createdAt,
});
const row = (id, type, createdAt = "2026-12-21T11:00:00Z") => ({ id, type, body: "{}", createdAt });
const base = {
  fault: "symphony-stop",
  startMaxId: 100,
  triggerId: 105,
  faultStartId: 106,
  faultEndId: 110,
  faultEffective: true,
  rows: [
    row(105, "gitlab_launch_reserved"),
    row(112, "gitlab_launch_recovered"),
    row(115, "gitlab_merge_intent"),
    merged(116),
  ],
  invariantsOk: true,
  gateOk: true,
};

test("a run that triggered, faulted, recovered and merged afterwards passes", () => {
  assert.deepEqual(evaluateRun(base), { ok: true, reasons: [], mergeEventId: 116 });
});

test("a ticket that was already merged before the run cannot pass", () => {
  // Re-running against a finished ticket: the trigger and the merge are old rows.
  const v = evaluateRun({
    ...base,
    triggerId: 50,
    rows: [row(50, "gitlab_launch_reserved"), merged(60)],
  });
  assert.equal(v.ok, false);
  assert.deepEqual(v.reasons.slice(0, 3), [
    "trigger row predates the run",
    "merged before the fault ended",
    "no confirmed merge after the fault",
  ]);
});

test("a fault that did not take effect fails the run", () => {
  assert.deepEqual(evaluateRun({ ...base, faultEffective: false }).reasons, [
    "fault did not take effect",
  ]);
});

test("symphony-stop and codex-kill need a relaunch or slot recovery after the fault", () => {
  for (const fault of ["symphony-stop", "codex-kill"]) {
    const v = evaluateRun({
      ...base,
      fault,
      rows: [row(105, "gitlab_launch_reserved"), merged(116)],
    });
    assert.deepEqual(v.reasons, ["no relaunch or slot recovery after the fault"], fault);
  }
});

test("watcher-stop needs a merge intent written by the restarted Watcher", () => {
  const v = evaluateRun({
    ...base,
    fault: "watcher-stop",
    rows: [row(105, "gitlab_launch_reserved"), row(108, "gitlab_merge_intent"), merged(116)],
  });
  assert.deepEqual(v.reasons, ["no merge intent recorded by the restarted Watcher"]);
  assert.equal(evaluateRun({ ...base, fault: "watcher-stop" }).ok, true);
});

test("vm-reboot needs a reservation before the boot, a recovery and a merge after it", () => {
  const boot = "2026-12-21T11:30:00Z";
  const good = [
    row(105, "gitlab_launch_reserved", "2026-12-21T11:00:00Z"),
    row(112, "gitlab_launch_recovered", "2026-12-21T11:40:00Z"),
    merged(116, "2026-12-21T11:50:00Z"),
  ];
  assert.equal(
    evaluateRun({ ...base, fault: "vm-reboot", rows: good, bootStartedAt: boot }).ok,
    true,
  );
  const noRecovery = good.filter((r) => r.type !== "gitlab_launch_recovered");
  assert.deepEqual(
    evaluateRun({ ...base, fault: "vm-reboot", rows: noRecovery, bootStartedAt: boot }).reasons,
    ["no launch slot recovered after the reboot"],
  );
  const reservedAfter = [
    row(105, "gitlab_launch_reserved", "2026-12-21T11:35:00Z"),
    ...good.slice(1),
  ];
  assert.deepEqual(
    evaluateRun({ ...base, fault: "vm-reboot", rows: reservedAfter, bootStartedAt: boot }).reasons,
    ["no launch reserved before the reboot"],
  );
});

test("broken invariants or a failed gate fail an otherwise recovered run", () => {
  assert.deepEqual(evaluateRun({ ...base, invariantsOk: false, gateOk: false }).reasons, [
    "journal invariants violated",
    "trust-boundary gate failed",
  ]);
});

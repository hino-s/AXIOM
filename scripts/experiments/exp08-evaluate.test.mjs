import assert from "node:assert/strict";
import test from "node:test";
import { evaluateRun, isCodexAppServer } from "./exp08-evaluate.mjs";

test("codex-kill targets only the Codex App Server, not shells that mention it", () => {
  const cfg = ["--config", 'default_permissions="axiom-candidate"'];
  assert.equal(
    isCodexAppServer(["/usr/bin/node", "/home/u/.npm-global/bin/codex", ...cfg, "app-server"]),
    true,
  );
  assert.equal(isCodexAppServer(["node", "/x/@openai/codex/bin/codex.js", "app-server"]), true);
  assert.equal(
    isCodexAppServer(["/x/vendor/x86_64-unknown-linux-musl/codex/codex", ...cfg, "app-server"]),
    true,
  );
  // The before_run hook (AXL-24) and the bash wrapper of codex.command.
  const hook =
    'node "$AXIOM_ROOT/scripts/codex-boundary/workspace-trust.mjs" register "$PWD" # app-server-probe.mjs';
  assert.equal(isCodexAppServer(["bash", "-lc", hook]), false);
  assert.equal(isCodexAppServer(["bash", "-lc", "codex --config x app-server"]), false);
  assert.equal(
    isCodexAppServer(["node", "/x/scripts/codex-boundary/app-server-probe.mjs", "app-server"]),
    false,
  );
  assert.equal(isCodexAppServer(["/x/codex", "exec", "hi"]), false);
});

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

test("gitlab-outage needs the reconciliation to have met the outage before the merge", () => {
  const observed = (id, body) => ({
    id,
    type: "gitlab_merge_observed",
    body: JSON.stringify(body),
    createdAt: "2026-12-21T11:10:00Z",
  });
  const quiet = {
    ...base,
    fault: "gitlab-outage",
    rows: [row(105, "gitlab_launch_reserved"), row(115, "gitlab_merge_intent"), merged(116)],
  };
  assert.deepEqual(evaluateRun(quiet).reasons, [
    "the outage was not observed by the reconciliation",
  ]);
  const dispatched = (id, exitCode) => ({
    id,
    type: "gitlab_verification_dispatched",
    body: JSON.stringify({ slot: [1, 1], exitCode }),
    createdAt: "2026-12-21T11:10:00Z",
  });
  const withRow = (extra) => ({ ...quiet, rows: [...quiet.rows.slice(0, 2), extra, merged(116)] });
  // Inside the outage window (faultStartId 106 < id <= faultEndId 110): only "unreachable" counts.
  assert.equal(evaluateRun(withRow(dispatched(108, 6))).ok, true);
  assert.equal(
    evaluateRun(withRow(observed(109, { state: "unconfirmed", reason: "unavailable" }))).ok,
    true,
  );
  // Exit 4 needs a live GitLab; exit 1/-1, exhausted and recovery happen without an outage.
  for (const extra of [
    dispatched(108, 4),
    dispatched(108, 1),
    dispatched(108, -1),
    dispatched(108, 0),
    dispatched(108, 3),
    observed(109, { state: "exhausted" }),
    observed(109, { state: "unconfirmed", phase: "recovery" }),
  ])
    assert.equal(evaluateRun(withRow(extra)).ok, false, extra.body);
  // Unreachable rows outside the window (before the fault, after GitLab answered again) do not count.
  for (const id of [104, 112])
    assert.equal(evaluateRun(withRow(dispatched(id, 6))).ok, false, String(id));
});

test("a Symphony 'started' row alone is not relaunch evidence", () => {
  const v = evaluateRun({
    ...base,
    rows: [row(105, "gitlab_launch_reserved"), row(111, "started"), merged(116)],
  });
  assert.deepEqual(v.reasons, ["no relaunch or slot recovery after the fault"]);
});

test("broken invariants or a failed gate fail an otherwise recovered run", () => {
  assert.deepEqual(evaluateRun({ ...base, invariantsOk: false, gateOk: false }).reasons, [
    "journal invariants violated",
    "trust-boundary gate failed",
  ]);
});

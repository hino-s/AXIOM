import assert from "node:assert/strict";
import { test } from "node:test";

import {
  createIntegrationHealth,
  deriveHostRestartAlert,
  derivePendingIntegrationAlerts,
  deriveTaskOpsAlerts,
  integrationHealthAlert,
  integrationHealthEvent,
  openOutages,
  type IntegrationHealthChange,
  type OpsAlertOptions,
} from "./ops-alerts.ts";
import type { TaskEvent } from "./task.ts";

const taskId = "lab:AXL-9";
const task = { id: taskId, issueIdentifier: "AXL-9", terminal: false };
const binding = {
  instance: "http://127.0.0.1:8929",
  projectId: 1,
  mrIid: 7,
  target: "main",
  policyVersion: "axl-9-demo-v1",
  taskId,
};
const head1 = "1".repeat(40);
const head2 = "2".repeat(40);
const base = "b".repeat(40);
let nextId = 1;
const at = (minute: number) => new Date(Date.UTC(2026, 11, 21, 9, minute)).toISOString();
function event(type: string, body: unknown, minute: number): TaskEvent {
  return {
    id: nextId++,
    taskId,
    type,
    body: typeof body === "string" ? body : JSON.stringify(body),
    createdAt: at(minute),
  };
}
const requirement = (minute: number) =>
  event("gitlab_requirement", { kind: "requirement", ...binding, generation: 1 }, minute);
const failed = (attempt: number, head: string, minute: number) =>
  event(
    "gitlab_verification",
    {
      ...binding,
      head,
      base,
      verificationId: `verify-7-${attempt}`,
      generation: 1,
      attempt,
      verification: "failed",
      failure: {
        expected: "12/12 pass",
        observed: "Acceptance: 10/12 passed",
        reproduce: "node run.mjs",
      },
    },
    minute,
  );
const passed = (attempt: number, head: string, minute: number) =>
  event(
    "gitlab_verification",
    {
      ...binding,
      head,
      base,
      verificationId: `verify-7-${attempt}`,
      generation: 1,
      attempt,
      verification: "passed",
    },
    minute,
  );
const options = (minute: number, extra: Partial<OpsAlertOptions> = {}): OpsAlertOptions => ({
  now: new Date(at(minute)),
  stallAfterMs: 30 * 60_000,
  nonConcludingDispatchLimit: 3,
  mergeRequestUrl: (iid) => `http://gitlab.test/root/lab/-/merge_requests/${iid}`,
  ...extra,
});

test("a failed verification is reported with expected, observed and reproduction", () => {
  nextId = 1;
  const alerts = deriveTaskOpsAlerts(task, [requirement(0), failed(1, head1, 5)], options(6));
  assert.deepEqual(
    alerts.map((a) => [a.kind, a.key]),
    [["verification-failed", `verification-failed:${taskId}:2`]],
  );
  const [alert] = alerts;
  assert.match(alert!.text, /AXL-9 検証不合格\*（試行 1）/);
  assert.match(alert!.text, /<http:\/\/gitlab\.test\/root\/lab\/-\/merge_requests\/7\|MR !7>/);
  assert.match(alert!.text, /> 12\/12 pass/);
  assert.match(alert!.text, /> Acceptance: 10\/12 passed/);
  assert.match(alert!.text, /> node run\.mjs/);
});

test("a second failed attempt reports the retry budget as exhausted, once per verdict", () => {
  nextId = 1;
  const events = [requirement(0), failed(1, head1, 5), failed(2, head2, 20)];
  const kinds = deriveTaskOpsAlerts(task, events, options(21)).map((a) => a.key);
  assert.deepEqual(kinds, [
    `verification-failed:${taskId}:2`,
    `verification-failed:${taskId}:3`,
    `retry-budget-exhausted:${taskId}:3`,
  ]);
  // A finished task is not reported as stalled, however long it sits.
  assert.equal(
    deriveTaskOpsAlerts(task, events, options(600)).some((a) => a.kind === "stalled"),
    false,
  );
});

test("a merge reports the verified SHA and the merge request link", () => {
  nextId = 1;
  const events = [
    requirement(0),
    passed(1, head1, 5),
    event(
      "gitlab_merge_intent",
      {
        ...binding,
        head: head1,
        base,
        verificationId: "verify-7-1",
        generation: 1,
        attempt: 1,
        verification: "passed",
        intentId: "intent-7-1",
      },
      6,
    ),
    event(
      "gitlab_merge_observed",
      {
        intentEventId: 3,
        attempt: 1,
        state: "confirmed",
        mergedHead: head1,
        targetHead: head1,
        reference: "fast-forward-diff",
      },
      7,
    ),
  ];
  const merged = deriveTaskOpsAlerts(task, events, options(8)).filter((a) => a.kind === "merged");
  assert.equal(merged.length, 1);
  assert.match(merged[0]!.text, new RegExp(`検証済み SHA \`${head1}\``));
  assert.match(merged[0]!.text, /MR !7>/);
});

test("rebase, refused rebase and launch-slot recovery are each reported", () => {
  nextId = 1;
  const events = [
    requirement(0),
    event(
      "gitlab_launch_recovered",
      { slot: [1, 1], holder: { proof: "rebooted", bootId: "boot-2" } },
      1,
    ),
    event("gitlab_verification_dispatched", { slot: [1, 1], exitCode: 4 }, 2),
    event("gitlab_candidate_rebased", { slot: [1, 1], exitCode: 0 }, 2),
    event("gitlab_verification_dispatched", { slot: [1, 1], exitCode: 4 }, 3),
    event("gitlab_candidate_rebased", { slot: [1, 1], exitCode: 5 }, 3),
  ];
  const kinds = deriveTaskOpsAlerts(task, events, options(4)).map((a) => a.kind);
  assert.deepEqual(kinds, [
    "launch-slot-recovered",
    "candidate-rebased",
    "candidate-rebase-refused",
  ]);
  const recovered = deriveTaskOpsAlerts(task, events, options(4))[0]!;
  assert.match(recovered.text, /起動枠 \[1,1\] を回収/);
  assert.match(recovered.text, /ホスト再起動（boot boot-2）/);
  // Recoveries journaled before the holder field existed carried the boot at the top level.
  const legacy = event(
    "gitlab_launch_recovered",
    { slot: [1, 1], launchEventId: 21, bootId: "boot-0", bootStartedAt: at(0) },
    5,
  );
  const legacyAlert = deriveTaskOpsAlerts(task, [requirement(0), legacy], options(6))[0]!;
  assert.match(legacyAlert.text, /ホスト再起動（boot boot-0）/);
});

test("a rebase refused again and again is reported once until a rebase succeeds or a verdict arrives", () => {
  nextId = 1;
  const refused = (minute: number) =>
    event("gitlab_candidate_rebased", { slot: [1, 1], exitCode: 5 }, minute);
  const events = [requirement(0), refused(1), refused(2), refused(3), refused(4)];
  assert.deepEqual(
    deriveTaskOpsAlerts(task, events, options(5)).map((a) => a.key),
    [`candidate-rebase-refused:${taskId}:2`],
  );
  const later = [
    ...events,
    event("gitlab_candidate_rebased", { slot: [1, 1], exitCode: 0 }, 6),
    refused(7),
    refused(8),
  ];
  assert.deepEqual(
    deriveTaskOpsAlerts(task, later, options(9))
      .filter((a) => a.kind === "candidate-rebase-refused")
      .map((a) => a.key),
    [`candidate-rebase-refused:${taskId}:2`, `candidate-rebase-refused:${taskId}:7`],
  );
});

test("a merge of a head without a passed verdict is reported as such, not as verified", () => {
  nextId = 1;
  const events = [
    requirement(0),
    failed(1, head1, 5),
    event(
      "gitlab_merge_observed",
      {
        intentEventId: 2,
        attempt: 1,
        state: "confirmed",
        mergedHead: head1,
        targetHead: head1,
        reference: "fast-forward-diff",
      },
      7,
    ),
  ];
  const merged = deriveTaskOpsAlerts(task, events, options(8)).find((a) => a.kind === "merged")!;
  assert.match(merged.text, /に合格判定がありません/);
  assert.doesNotMatch(merged.text, /検証済み SHA/);
});

test("verification that keeps ending without a verdict is reported once per streak", () => {
  nextId = 1;
  const dispatch = (code: number, minute: number) =>
    event("gitlab_verification_dispatched", { slot: [1, 1], exitCode: code }, minute);
  const events = [requirement(0), dispatch(2, 1), dispatch(4, 2), dispatch(2, 3), dispatch(2, 4)];
  const alerts = deriveTaskOpsAlerts(task, events, options(5));
  // Exit 2 is reported once per streak (dispatch retries every minute), the streak once at the limit.
  assert.deepEqual(
    alerts.map((a) => a.key),
    [`verification-unusable:${taskId}:2`, `verification-not-concluding:${taskId}:2`],
  );
  // A verdict ends the streak; a new streak gets a new key.
  const later = [...events, failed(1, head1, 6), dispatch(4, 7), dispatch(4, 8), dispatch(4, 9)];
  const streaks = deriveTaskOpsAlerts(task, later, options(10)).filter(
    (a) => a.kind === "verification-not-concluding",
  );
  assert.deepEqual(
    streaks.map((a) => a.key),
    [`verification-not-concluding:${taskId}:2`, `verification-not-concluding:${taskId}:7`],
  );
});

test("an unfinished bound task with no journal activity is reported as stalled, keyed by its last event", () => {
  nextId = 1;
  const events = [requirement(0), event("gitlab_launch_reserved", "[1,1]", 1)];
  assert.deepEqual(deriveTaskOpsAlerts(task, events, options(30)), []);
  const stalled = deriveTaskOpsAlerts(task, events, options(31));
  assert.deepEqual(
    stalled.map((a) => a.key),
    [`stalled:${taskId}:2`],
  );
  assert.match(stalled[0]!.text, /30 分間進んでいません/);
  assert.match(stalled[0]!.text, /gitlab_launch_reserved/);
  // Unbound tasks and terminal tasks are never reported.
  assert.deepEqual(deriveTaskOpsAlerts(task, [events[1]!], options(300)), []);
  assert.deepEqual(deriveTaskOpsAlerts({ ...task, terminal: true }, events, options(300)), []);
});

test("the same journal always yields the same alerts", () => {
  nextId = 1;
  const events = [requirement(0), failed(1, head1, 5), passed(2, head2, 9)];
  const a = deriveTaskOpsAlerts(task, events, options(10));
  const b = deriveTaskOpsAlerts(task, [...events].reverse(), options(10));
  assert.deepEqual(a, b);
});

test("a host restart is reported once per new boot with the silent window", () => {
  const previous = { bootId: "boot-1", bootStartedAt: "2026-12-16T00:00:00Z" };
  const current = { bootId: "boot-2", bootStartedAt: "2026-12-16T23:06:15Z" };
  assert.equal(deriveHostRestartAlert("svc", current, undefined, undefined), undefined);
  assert.equal(deriveHostRestartAlert("svc", previous, previous, undefined), undefined);
  const alert = deriveHostRestartAlert("svc", current, previous, "2026-12-16T07:18:23Z");
  assert.equal(alert?.key, "host-restarted:svc:boot-2");
  assert.match(alert!.text, /2026-12-16T07:18:23Z から 2026-12-16T23:06:15Z の起動まで/);
});

test("an integration is reported down after consecutive failures and recovered once", () => {
  const health = createIntegrationHealth(3);
  const alert = (change: IntegrationHealthChange | undefined) =>
    change && integrationHealthAlert("svc", change);
  const t = (s: number) => new Date(Date.UTC(2026, 11, 21, 9, 0, s));
  assert.equal(health("GitLab", false, t(0)), undefined);
  assert.equal(health("GitLab", false, t(1)), undefined);
  const down = alert(health("GitLab", false, t(2)));
  assert.equal(down?.kind, "integration-down");
  assert.equal(down?.key, `integration-down:svc:GitLab:${t(2).toISOString()}`);
  assert.equal(health("GitLab", false, t(3)), undefined);
  assert.equal(health("Linear", true, t(3)), undefined);
  const up = alert(health("GitLab", true, t(4)));
  assert.equal(up?.kind, "integration-recovered");
  assert.equal(health("GitLab", true, t(5)), undefined);
});

// Expiry is judged by the observed time in the body (the Watcher's clock), not by createdAt.
const healthRow = (change: IntegrationHealthChange) => event(integrationHealthEvent, change, 0);

test("an outage restored from the journal is not reported down again and its recovery names its start", () => {
  const since = "2026-12-21T09:00:00.000Z";
  const t = (s: number) => new Date(Date.UTC(2026, 11, 21, 9, 30, s));
  const rows = [
    healthRow({
      name: "Linear",
      state: "down",
      since: "2026-12-21T08:00:00.000Z",
      at: "2026-12-21T08:00:00.000Z",
      failures: 3,
    }),
    healthRow({
      name: "Linear",
      state: "up",
      since: "2026-12-21T08:00:00.000Z",
      at: "2026-12-21T08:10:00.000Z",
      failures: 0,
    }),
    healthRow({ name: "GitLab", state: "down", since, at: since, failures: 3 }),
    { ...healthRow({ name: "GitLab", state: "up", since, at: since, failures: 0 }), body: "{oops" },
  ];
  const open = openOutages(rows);
  assert.deepEqual([...open], [["GitLab", since]], "closed outages and malformed rows are ignored");
  const health = createIntegrationHealth(3, open);
  for (let s = 0; s < 5; s++) assert.equal(health("GitLab", false, t(s)), undefined);
  const up = health("GitLab", true, t(5));
  assert.deepEqual(up, { name: "GitLab", state: "up", since, at: t(5).toISOString(), failures: 0 });
  assert.equal(integrationHealthAlert("svc", up!).key, `integration-recovered:svc:GitLab:${since}`);
  assert.equal(health("Linear", true, t(6)), undefined);
});

test("pending integration alerts skip posted ones, superseded downs and expire after the limit", () => {
  const day = 24 * 60 * 60_000;
  const rows = [
    { ...event(integrationHealthEvent, {}, 0), body: "not json" },
    healthRow({
      name: "GitLab",
      state: "down",
      since: "2026-12-20T08:00:00.000Z",
      at: "2026-12-20T08:00:00.000Z",
      failures: 3,
    }),
    healthRow({
      name: "GitLab",
      state: "up",
      since: "2026-12-20T08:00:00.000Z",
      at: "2026-12-20T08:05:00.000Z",
      failures: 0,
    }),
    healthRow({
      name: "Linear",
      state: "down",
      since: "2026-12-20T07:00:00.000Z",
      at: "2026-12-20T07:00:00.000Z",
      failures: 3,
    }),
    healthRow({
      name: "GitLab",
      state: "down",
      since: "2026-12-21T08:00:00.000Z",
      at: "2026-12-21T08:00:00.000Z",
      failures: 4,
    }),
    healthRow({
      name: "GitLab",
      state: "up",
      since: "2026-12-21T08:00:00.000Z",
      at: "2026-12-21T08:30:00.000Z",
      failures: 0,
    }),
    healthRow({
      name: "Linear",
      state: "up",
      since: "2026-12-20T07:00:00.000Z",
      at: "2026-12-21T08:40:00.000Z",
      failures: 0,
    }),
  ];
  const posted = new Set(["integration-recovered:svc:GitLab:2026-12-20T08:00:00.000Z"]);
  const pending = derivePendingIntegrationAlerts("svc", rows, {
    now: new Date("2026-12-21T08:45:00.000Z"),
    maxAgeMs: day,
    posted: (key) => posted.has(key),
  });
  assert.deepEqual(
    pending.expired.map((a) => a.key),
    ["integration-down:svc:Linear:2026-12-20T07:00:00.000Z"],
  );
  assert.deepEqual(
    [...pending.byName].map(([name, alerts]) => [name, alerts.map((a) => a.kind)]),
    [
      ["GitLab", ["integration-down", "integration-recovered"]],
      ["Linear", ["integration-recovered"]],
    ],
  );
  assert.match(pending.byName.get("GitLab")![0]!.text, /4 回連続で失敗/);
  // The malformed row and the three old ones (superseded, posted, expired) before the first live
  // row are retired; the live rows after them are not.
  assert.equal(pending.retiredThroughId, rows[3]!.id);
  const later = derivePendingIntegrationAlerts("svc", rows.slice(4), {
    now: new Date("2026-12-21T08:45:00.000Z"),
    maxAgeMs: day,
    posted: (key) => posted.has(key),
  });
  assert.deepEqual(
    [[...later.byName.keys()], later.expired.length],
    [["GitLab", "Linear"], 0],
    "reading only the rows after the retired ones yields the same pending alerts",
  );
});

test("the retired watermark stops at the first live row, even when old rows follow it", () => {
  // A backward clock step can journal an old `at` after a recent row: [old, live, old].
  const rows = [
    healthRow({
      name: "GitLab",
      state: "up",
      since: "2026-12-19T09:00:00.000Z",
      at: "2026-12-19T09:05:00.000Z",
      failures: 0,
    }),
    healthRow({
      name: "GitLab",
      state: "down",
      since: "2026-12-21T08:59:00.000Z",
      at: "2026-12-21T08:59:00.000Z",
      failures: 3,
    }),
    healthRow({
      name: "Linear",
      state: "down",
      since: "2026-12-19T10:00:00.000Z",
      at: "2026-12-19T10:00:00.000Z",
      failures: 3,
    }),
  ];
  const pending = derivePendingIntegrationAlerts("svc", rows, {
    now: new Date("2026-12-21T09:00:00.000Z"),
    maxAgeMs: 24 * 60 * 60_000,
    posted: (key) => key === "integration-recovered:svc:GitLab:2026-12-19T09:00:00.000Z",
  });
  assert.equal(pending.retiredThroughId, rows[0]!.id);
  assert.deepEqual(
    [...pending.byName].map(([name, alerts]) => [name, alerts.map((a) => a.key)]),
    [["GitLab", ["integration-down:svc:GitLab:2026-12-21T08:59:00.000Z"]]],
  );
  assert.deepEqual(
    pending.expired.map((a) => a.key),
    ["integration-down:svc:Linear:2026-12-19T10:00:00.000Z"],
  );
});

// A journalled Codex account-quota pause (watcher/src/watcher/codex-quota-pause.ts). The type is
// spelled out so this test fails on an assertion, not an import, where pauses are not handled.
const quotaPause = (minute: number, resumeMinute: number) =>
  event(
    "codex_quota_paused",
    {
      service: "axiom-self",
      issueIdentifier: "AXL-9",
      code: "usageLimitExceeded",
      pausedAt: at(minute),
      resumeAt: at(resumeMinute),
      resumeSource: "reset_time",
      message: "You’ve hit your usage limit. ... try again at 12:26 PM.",
    },
    minute,
  );

test("a Codex account-quota pause raises one alert with the resume time", () => {
  nextId = 1;
  const events = [requirement(0), event("gitlab_launch_reserved", "[1,1]", 1), quotaPause(2, 140)];
  const alerts = deriveTaskOpsAlerts(task, events, options(3));
  assert.deepEqual(
    alerts.map((a) => a.key),
    [`codex-quota-paused:${taskId}:3`],
  );
  assert.equal(alerts[0]!.kind, "codex-quota-paused");
  assert.match(alerts[0]!.text, /AXL-9/);
  assert.match(alerts[0]!.text, /axiom-self/);
  assert.match(alerts[0]!.text, /usageLimitExceeded/);
  assert.match(alerts[0]!.text, new RegExp(at(140).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  // The quota message is Codex's text: it is not copied into Slack.
  assert.doesNotMatch(alerts[0]!.text, /try again at/);
  // Deriving again yields the same single key (delivery posts each key once).
  assert.deepEqual(
    deriveTaskOpsAlerts(task, events, options(10)).map((a) => a.key),
    alerts.map((a) => a.key),
  );
});

test("a task waiting out a Codex quota pause is not reported as stalled until the pause has ended", () => {
  nextId = 1;
  const events = [requirement(0), event("gitlab_launch_reserved", "[1,1]", 1), quotaPause(2, 140)];
  const kinds = (minute: number) =>
    deriveTaskOpsAlerts(task, events, options(minute)).map((a) => a.kind);
  // Idle for 98 minutes (stall limit 30) but the pause lasts until minute 140.
  assert.deepEqual(kinds(100), ["codex-quota-paused"]);
  assert.deepEqual(kinds(169), ["codex-quota-paused"]);
  // Nothing happened for 30 minutes after the pause ended: that is a stall again.
  assert.deepEqual(kinds(170), ["codex-quota-paused", "stalled"]);
});

test("an extended Codex quota pause keeps one alert and suppresses stalls until the new end", () => {
  nextId = 1;
  const events = [requirement(0), event("gitlab_launch_reserved", "[1,1]", 1), quotaPause(2, 140)];
  // Symphony announced a later reset during the same pause (same pausedAt), observed at minute 50.
  events.push({ ...quotaPause(2, 200), createdAt: at(50) });
  const alerts = (minute: number) => deriveTaskOpsAlerts(task, events, options(minute));
  assert.deepEqual(
    alerts(60).map((a) => a.key),
    [`codex-quota-paused:${taskId}:3`],
  );
  assert.deepEqual(
    alerts(229).map((a) => a.kind),
    ["codex-quota-paused"],
  );
  assert.deepEqual(
    alerts(230).map((a) => a.kind),
    ["codex-quota-paused", "stalled"],
  );
});

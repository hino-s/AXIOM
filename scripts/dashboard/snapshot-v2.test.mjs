import assert from "node:assert/strict";
import { test } from "node:test";

import { buildSnapshotV2, limits } from "./snapshot-v2.mjs";

const A = "a".repeat(40);
const B = "b".repeat(40);
let id = 0;
const ev = (task, type, at, body = null) => ({
  id: ++id,
  task_id: task,
  type,
  created_at: at,
  body: body === null ? null : JSON.stringify(body),
});
const instances = [
  {
    name: "axiom-lab",
    label: "外部アプリ",
    projectId: 1,
    projectPath: "root/lab",
    state: { codex_totals: { total_tokens: 1200 } },
  },
  { name: "axiom-self", label: "AXIOM 自身", projectId: 2, projectPath: "root/self", state: null },
];
const base = (over = {}) =>
  buildSnapshotV2({
    tasks: [],
    events: [],
    evidence: {},
    instances,
    interventions: [],
    services: {},
    boundaryGateOk: true,
    limits,
    now: new Date("2026-12-23T06:00:00Z"),
    ...over,
  });

test("a merged task carries its verdicts, acceptance, regression and both SHAs", () => {
  const s = base({
    tasks: [
      {
        id: "axiom-lab:AXL-7",
        issue_identifier: "AXL-7",
        title: "Card",
        linear_state_type: "started",
      },
    ],
    events: [
      ev("axiom-lab:AXL-7", "started", "2026-12-23T05:00:00Z"),
      ev("axiom-lab:AXL-7", "ended", "2026-12-23T05:04:00Z"),
      ev("axiom-lab:AXL-7", "gitlab_verification", "2026-12-23T05:05:00Z", {
        verification: "failed",
      }),
      ev("axiom-lab:AXL-7", "gitlab_verification", "2026-12-23T05:09:00Z", {
        verification: "passed",
      }),
      ev("axiom-lab:AXL-7", "gitlab_merge_observed", "2026-12-23T05:09:30Z", {
        state: "confirmed",
        mergedHead: A,
      }),
    ],
    evidence: {
      "AXL-7-g1-a1": {
        head: B,
        report: { protectedAcceptance: [true, false] },
        gate: { evidence: { verification: "behavior-mismatch" } },
      },
      "AXL-7-g1-a2": {
        head: A,
        report: { protectedAcceptance: [true, true], regressionTestsPassed: true },
        gate: { evidence: { verification: "passed" } },
      },
    },
  });
  const [task] = s.tasks;
  assert.equal(s.version, 2);
  assert.deepEqual(
    {
      state: task.state,
      attempts: task.attempts,
      acceptance: task.acceptance,
      regressionPassed: task.regressionPassed,
      verifiedSha: task.verifiedSha,
      mergedSha: task.mergedSha,
      stage: task.stage,
    },
    {
      state: "merged",
      attempts: 2,
      acceptance: { passed: 2, total: 2 },
      regressionPassed: true,
      verifiedSha: A,
      mergedSha: A,
      stage: null,
    },
  );
  assert.deepEqual(
    task.verifications.map((v) => v.passed),
    [false, true],
  );
  assert.equal(task.mergedAt, "2026-12-23T05:09:30.000Z");
});

test("active tasks get the stage of their latest event; unmerged inactive tasks are halted", () => {
  const t = (n, state = "started") => ({
    id: `axiom-self:AXL-${n}`,
    issue_identifier: `AXL-${n}`,
    title: `T${n}`,
    linear_state_type: state,
  });
  const s = base({
    tasks: [t(1), t(2), t(3), t(4), t(5), t(6, "backlog")],
    events: [
      ev("axiom-self:AXL-1", "started", "2026-12-23T05:00:00Z"),
      ev("axiom-self:AXL-2", "started", "2026-12-23T05:00:00Z"),
      ev("axiom-self:AXL-2", "ended", "2026-12-23T05:03:00Z"),
      ev("axiom-self:AXL-3", "started", "2026-12-23T05:00:00Z"),
      ev("axiom-self:AXL-3", "ended", "2026-12-23T05:03:00Z"),
      ev("axiom-self:AXL-3", "gitlab_verification", "2026-12-23T05:04:00Z", {
        verification: "passed",
      }),
      ev("axiom-self:AXL-4", "started", "2026-12-23T05:00:00Z"),
      ev("axiom-self:AXL-4", "ended", "2026-12-23T05:03:00Z"),
      ev("axiom-self:AXL-4", "gitlab_verification", "2026-12-23T05:04:00Z", {
        verification: "failed",
      }),
      ev("axiom-self:AXL-5", "started", "2026-12-23T05:00:00Z"),
      ev("axiom-self:AXL-5", "gitlab_merge_intent", "2026-12-23T05:05:00Z", {}),
      ev("axiom-self:AXL-6", "started", "2026-12-23T05:00:00Z"),
    ],
  });
  const stage = Object.fromEntries(s.tasks.map((x) => [x.identifier, [x.state, x.stage]]));
  assert.deepEqual(stage, {
    "AXL-1": ["running", "implement"],
    "AXL-2": ["running", "verify"],
    "AXL-3": ["running", "gate"],
    "AXL-4": ["running", "implement"],
    "AXL-5": ["running", "merge"],
    "AXL-6": ["halted", null],
  });
  const running = s.instances.find((i) => i.name === "axiom-self").running;
  assert.equal(running.length, 5);
  assert.deepEqual(
    running.find((r) => r.identifier === "AXL-4"),
    {
      identifier: "AXL-4",
      title: "T4",
      stage: "implement",
      since: "2026-12-23T05:04:00.000Z",
      retry: true,
    },
  );
  assert.equal(running.find((r) => r.identifier === "AXL-2").retry, false);
});

test("instances report reachability and token totals; services are normalised", () => {
  const s = base({ services: { "axiom-watcher": "active", odd: "weird" }, boundaryGateOk: "yes" });
  assert.deepEqual(
    s.instances.map((i) => [i.name, i.reachable, i.codexTokens, i.project.id]),
    [
      ["axiom-lab", true, 1200, 1],
      ["axiom-self", false, 0, 2],
    ],
  );
  assert.deepEqual(s.services, [
    { name: "axiom-watcher", state: "active" },
    { name: "odd", state: "unknown" },
  ]);
  assert.equal(s.boundaryGateOk, false);
});

test("events are humanised kinds, newest first and bounded; unknown types and unconfirmed merges are dropped", () => {
  const s = base({
    eventLimit: 3,
    events: [
      ev("axiom-lab:AXL-1", "started", "2026-12-23T05:00:00Z"),
      ev("axiom-lab:AXL-1", "status_timeline", "2026-12-23T05:00:01Z"),
      ev("axiom-lab:AXL-1", "gitlab_verification", "2026-12-23T05:01:00Z", {
        verification: "failed",
      }),
      ev("axiom-lab:AXL-1", "gitlab_merge_observed", "2026-12-23T05:02:00Z", {
        state: "unconfirmed",
      }),
      ev("axiom-lab:AXL-1", "gitlab_verification", "2026-12-23T05:03:00Z", {
        verification: "passed",
      }),
      ev("axiom-lab:AXL-1", "gitlab_merge_observed", "2026-12-23T05:04:00Z", {
        state: "confirmed",
        mergedHead: A,
      }),
      ev("host:boot", "host_boot", "2026-12-23T04:00:00Z"),
    ],
  });
  assert.deepEqual(
    s.events.map((e) => e.kind),
    ["merged", "verification-passed", "verification-failed"],
  );
  assert.equal(s.events[0].identifier, "AXL-1");
});

test("tasks without a start, of unknown instances or with non-ticket ids are left out", () => {
  const s = base({
    tasks: [
      {
        id: "axiom-lab:AXL-1",
        issue_identifier: "AXL-1",
        title: "no start",
        linear_state_type: "started",
      },
      {
        id: "other:AXL-2",
        issue_identifier: "AXL-2",
        title: "unknown instance",
        linear_state_type: "started",
      },
      {
        id: "watcher:axiom-self",
        issue_identifier: "watcher:axiom-self",
        title: "x",
        linear_state_type: "started",
      },
    ],
    events: [
      ev("other:AXL-2", "started", "2026-12-23T05:00:00Z"),
      ev("watcher:axiom-self", "started", "2026-12-23T05:00:00Z"),
    ],
  });
  assert.deepEqual(s.tasks, []);
});

test("interventions are newest first with actor human unless hermes, and only ticket ids", () => {
  const s = base({
    interventions: [
      { at: "2026-12-22T10:00:00+09:00", kind: "trust-boundary" },
      {
        at: "2026-12-23T10:00:00+09:00",
        actor: "hermes",
        kind: "false-verdict",
        falseVerdictTasks: ["AXL-32", "../x"],
      },
      null,
      { kind: "missing-time" },
    ],
  });
  assert.deepEqual(s.interventions, [
    { at: "2026-12-23T01:00:00.000Z", actor: "hermes", kind: "false-verdict", tasks: ["AXL-32"] },
    { at: "2026-12-22T01:00:00.000Z", actor: "human", kind: "trust-boundary", tasks: [] },
  ]);
});

test("the snapshot holds no SHA that is not 40 hex characters and no secret-looking fields", () => {
  const s = base({
    tasks: [
      {
        id: "axiom-lab:AXL-9",
        issue_identifier: "AXL-9",
        title: "x",
        linear_state_type: "started",
      },
    ],
    events: [
      ev("axiom-lab:AXL-9", "started", "2026-12-23T05:00:00Z"),
      ev("axiom-lab:AXL-9", "gitlab_merge_observed", "2026-12-23T05:04:00Z", {
        state: "confirmed",
        mergedHead: "not-a-sha",
      }),
    ],
    evidence: {
      "AXL-9-g1-a1": {
        head: "zz",
        gate: { evidence: { verification: "passed" } },
        token: "glpat-x",
      },
    },
  });
  assert.equal(s.tasks[0].mergedSha, null);
  assert.equal(s.tasks[0].verifiedSha, null);
  assert.doesNotMatch(JSON.stringify(s), /glpat|token"|secret/i);
});

test("each task carries its verification evidence: cases, tests, verified files, verdict and landing", () => {
  const H = "c".repeat(64);
  const s = base({
    tasks: [
      { id: "axiom-lab:AXL-8", issue_identifier: "AXL-8", title: "x", linear_state_type: "done" },
    ],
    events: [
      ev("axiom-lab:AXL-8", "started", "2026-12-23T05:00:00Z"),
      ev("axiom-lab:AXL-8", "gitlab_merge_observed", "2026-12-23T05:09:00Z", {
        state: "confirmed",
        mergedHead: A,
      }),
    ],
    evidence: {
      "AXL-8-g1-a2": {
        attempt: 2,
        mrIid: 31,
        policy: "axl-8-v1",
        head: A,
        base: B,
        startedAt: "2026-12-23T05:08:00Z",
        finishedAt: "2026-12-23T05:08:30.5Z",
        report: {
          acceptanceCases: [
            { name: "renders", passed: true },
            { name: 5, passed: true },
            { name: "x".repeat(300), passed: false },
          ],
          candidateTestsPassed: true,
          regressionTestsPassed: true,
          blobs: { "src/a.ts": H, "../etc/passwd": H, "src/b.ts": "short" },
          failure: { observed: "candidate-controlled output" },
        },
        gate: {
          evidence: { verification: "passed", projectId: 1 },
          landing: { publication: "confirmed", observedHead: A },
        },
      },
      "AXL-8-g1-a1": {
        attempt: 1,
        head: "zz",
        report: { protectedAcceptance: [true, false] },
        gate: { evidence: { verification: "Behavior Mismatch!" } },
      },
    },
  });
  const [first, second] = s.tasks[0].evidence;
  assert.deepEqual(first, {
    attempt: 1,
    policy: null,
    projectId: null,
    mrIid: null,
    head: null,
    base: null,
    startedAt: null,
    finishedAt: null,
    verdict: "unknown",
    publication: null,
    landedHead: null,
    candidateTestsPassed: null,
    regressionTestsPassed: null,
    cases: [
      { name: "受け入れテスト 1", passed: true },
      { name: "受け入れテスト 2", passed: false },
    ],
    files: [],
  });
  assert.deepEqual(second, {
    attempt: 2,
    policy: "axl-8-v1",
    projectId: 1,
    mrIid: 31,
    head: A,
    base: B,
    startedAt: "2026-12-23T05:08:00.000Z",
    finishedAt: "2026-12-23T05:08:30.500Z",
    verdict: "passed",
    publication: "confirmed",
    landedHead: A,
    candidateTestsPassed: true,
    regressionTestsPassed: true,
    cases: [
      { name: "renders", passed: true },
      { name: "x".repeat(160), passed: false },
    ],
    files: [{ path: "src/a.ts", sha256: H }],
  });
  assert.doesNotMatch(JSON.stringify(s), /candidate-controlled/);
});

test("evidence is bounded: newest 20 tasks, 5 attempts, 30 cases of 160 characters, 20 files; odd times and policies dropped", () => {
  const H = "d".repeat(64);
  const tasks = [];
  const events = [];
  const evidence = {};
  for (let n = 1; n <= 22; n++) {
    tasks.push({
      id: `axiom-lab:AXL-${n}`,
      issue_identifier: `AXL-${n}`,
      title: "t",
      linear_state_type: "started",
    });
    events.push(
      ev(`axiom-lab:AXL-${n}`, "started", new Date(Date.UTC(2026, 11, 23, 0, n)).toISOString()),
    );
    for (let a = 1; a <= 7; a++)
      evidence[`AXL-${n}-g1-a${a}`] = {
        attempt: a,
        policy: a === 7 ? "Bad Policy!" : "axl-1-v2",
        startedAt: a === 7 ? "1" : "2026-12-23T00:00:00Z",
        report: {
          acceptanceCases: Array.from({ length: 40 }, (_, i) => ({
            name: `${"n".repeat(300)}${i}`,
            passed: true,
          })),
          blobs: Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`src/f${i}.ts`, H])),
        },
      };
  }
  const s = base({ tasks, events, evidence });
  assert.equal(s.tasks.length, 22);
  assert.deepEqual(
    s.tasks.map((t) => t.evidence.length),
    [...Array(20).fill(5), 0, 0],
  );
  const last = s.tasks[0].evidence.at(-1);
  assert.equal(last.attempt, 7);
  assert.equal(last.policy, null);
  assert.equal(last.startedAt, null);
  assert.equal(s.tasks[0].evidence[0].policy, "axl-1-v2");
  assert.equal(last.cases.length, 30);
  assert.equal(last.cases[0].name.length, 160);
  assert.equal(last.files.length, 20);
});

// Symphony runs a ticket while Linear still says Todo ("unstarted"); it moves to In Review when the
// run ends. The live Symphony running list and Todo/In Progress both mean the task is active.
test("a task Symphony is running, or one still in Todo/In Progress, is running; backlog and done are halted", () => {
  const t = (n, state) => ({
    id: `axiom-lab:AXL-${n}`,
    issue_identifier: `AXL-${n}`,
    title: `T${n}`,
    linear_state_type: state,
  });
  const s = base({
    instances: [
      {
        name: "axiom-lab",
        label: "lab",
        projectId: 1,
        projectPath: "root/lab",
        state: { running: [{ issue_identifier: "AXL-1" }], codex_totals: {} },
      },
      { name: "axiom-self", label: "self", projectId: 2, projectPath: "root/self", state: null },
    ],
    tasks: [
      t(1, "unstarted"),
      t(2, "unstarted"),
      t(3, "backlog"),
      t(4, "completed"),
      t(5, null),
      t(6, "started"),
    ],
    events: [1, 2, 3, 4, 5, 6].map((n) =>
      ev(`axiom-lab:AXL-${n}`, "started", "2026-12-23T05:00:00Z"),
    ),
  });
  assert.deepEqual(Object.fromEntries(s.tasks.map((x) => [x.identifier, x.state])), {
    "AXL-1": "running",
    "AXL-2": "running",
    "AXL-3": "halted",
    "AXL-4": "halted",
    "AXL-5": "halted",
    "AXL-6": "running",
  });
  // A task Symphony runs is active even if Linear already moved it to backlog/completed.
  const s2 = base({
    instances: [
      {
        name: "axiom-lab",
        label: "lab",
        projectId: 1,
        projectPath: "root/lab",
        state: { running: [{ issue_identifier: "AXL-3" }] },
      },
    ],
    tasks: [t(3, "backlog")],
    events: [ev("axiom-lab:AXL-3", "started", "2026-12-23T05:00:00Z")],
  });
  assert.equal(s2.tasks[0].state, "running");
  assert.deepEqual(
    s2.instances[0].running.map((r) => [r.identifier, r.stage]),
    [["AXL-3", "implement"]],
  );
});

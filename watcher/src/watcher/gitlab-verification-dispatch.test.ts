import * as taskState from "../domain/gitlab-task-state.ts";
import { insertTaskEvent } from "../persistence/store-helpers.ts";
import { createGitLabLinearMirror } from "./gitlab-linear-mirror.ts";
import { deriveTaskOpsAlerts } from "../domain/ops-alerts.ts";
import { checkTaskInvariants } from "../domain/journal-invariants.ts";

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import {
  gitLabVerificationEvent,
  parseGitLabRequirement,
} from "../domain/gitlab-reconciliation.ts";
import { createDatabase } from "../persistence/database.ts";
import { gitLabLaunchIsCurrent, reserveGitLabLaunch } from "../persistence/gitlab-journal.ts";
import { WatcherStore } from "../persistence/store.ts";
import {
  createGitLabVerificationDispatch,
  gitLabCandidateRebasedEvent,
  gitLabVerificationDispatchedEvent,
} from "./gitlab-verification-dispatch.ts";
import { linearTeams } from "./runner.test-support.ts";

const taskId = "service-a:ENG-1";
const instance = "http://127.0.0.1:8929";

async function fixture(context: TestContext, extraEnv: Record<string, string> = {}) {
  const directory = await mkdtemp(join(tmpdir(), "watcher-gitlab-dispatch-"));
  const database = createDatabase(join(directory, "watcher.db"));
  const store = new WatcherStore(database.db);
  context.after(async () => {
    database.close();
    await rm(directory, { recursive: true, force: true });
  });
  store.syncDefinitions(
    [{ name: "service-a", url: "https://watcher.test/state", linearTeam: "workspace-a-eng" }],
    linearTeams(),
  );
  store.replaceSnapshots({
    "service-a": {
      running: [{ issue_identifier: "ENG-1", state: "In Progress" }],
      retrying: [],
      blocked: [],
    },
  });
  store.recordGitLabRequirement({
    kind: "requirement",
    instance,
    projectId: 1,
    mrIid: 3,
    target: "main",
    policyVersion: "axl-07b-slug-v1",
    taskId,
    generation: 1,
  });
  let linearState = "In Progress";
  const runs: Array<{ taskId: string; env: NodeJS.ProcessEnv; script: string }> = [];
  let exitCode = 0;
  let now = 0;
  const env = {
    WATCHER_GITLAB_VERIFIER_SCRIPT: "/trusted/axiom/scripts/gitlab-verification-job.mjs",
    WATCHER_GITLAB_LINEAR_VERIFY_STATUS: "In Review",
    WATCHER_GITLAB_LINEAR_MIRROR_TEAM: "team-1",
    WATCHER_GITLAB_LINEAR_MIRROR_TOKEN: "lin_api_test",
    SLACK_BOT_TOKEN: "xoxb-test",
    PATH: "/usr/bin",
    AXIOM_GITLAB_GATE_TOKEN_FILE: "/trusted/secrets/gate.token",
    ...extraEnv,
  };
  const exitCodes = new Map<string, number>();
  const dispatch = createGitLabVerificationDispatch(
    store,
    env,
    (async () => ({
      issue: { identifier: "ENG-1", state: { name: linearState }, team: { id: "team-1" } },
    })) as never,
    async (script, id, childEnv) => {
      runs.push({ taskId: id, env: childEnv, script });
      return exitCodes.get(script) ?? exitCode;
    },
    () => now,
    () => {},
  )!;
  return {
    store,
    database,
    dispatch,
    runs,
    setLinearState: (state: string) => (linearState = state),
    setExitCode: (code: number) => (exitCode = code),
    setScriptExit: (script: string, code: number) => exitCodes.set(script, code),
    advance: (ms: number) => (now += ms),
  };
}

test("verification starts only after the current attempt hands off, without Watcher secrets", async (context) => {
  const { database, dispatch, runs, setLinearState, store } = await fixture(context);
  await dispatch();
  assert.equal(runs.length, 0, "no launch slot was reserved yet");

  assert.equal(reserveGitLabLaunch(database.db, taskId), 1);
  await dispatch();
  assert.equal(runs.length, 0, "the agent has not handed off the candidate");

  setLinearState("In Review");
  await dispatch();
  assert.equal(runs.length, 1);
  assert.equal(runs[0].taskId, taskId);
  assert.deepEqual(Object.keys(runs[0].env).sort(), ["AXIOM_GITLAB_GATE_TOKEN_FILE", "PATH"]);
  assert.equal(
    store.countEventsWithBody(
      taskId,
      gitLabVerificationDispatchedEvent,
      '{"slot":[1,1],"exitCode":0}',
    ),
    1,
  );
});

test("a recorded receipt for the attempt stops dispatch; an unusable run waits before retrying", async (context) => {
  const { database, dispatch, runs, setLinearState, setExitCode, advance, store } =
    await fixture(context);
  reserveGitLabLaunch(database.db, taskId);
  setLinearState("In Review");
  setExitCode(2);
  await dispatch();
  await dispatch();
  assert.equal(runs.length, 1, "cooldown after an unusable verification run");
  advance(61_000);
  setExitCode(0);
  await dispatch();
  assert.equal(runs.length, 2);

  store.recordGitLabReceipt({
    instance,
    projectId: 1,
    mrIid: 3,
    target: "main",
    head: "b".repeat(40),
    base: "a".repeat(40),
    policyVersion: "axl-07b-slug-v1",
    taskId,
    verificationId: "verify-3-1",
    generation: 1,
    attempt: 1,
    verification: "failed",
  });
  assert.equal(
    store.getGitLabTaskEvents(taskId).filter((e) => e.type === gitLabVerificationEvent).length,
    1,
  );
  advance(61_000);
  await dispatch();
  assert.equal(runs.length, 2, "the attempt already has verification evidence");
});

// 07B: after AXL-2 merged, AXL-3's verified-ahead candidate sat on the old main and the gate could
// never land it. A stale-candidate exit now triggers the trusted rebase, then verification again.
test("a stale candidate is rebased and verified again on the next cycle", async (context) => {
  const verifier = "/trusted/axiom/scripts/gitlab-verification-job.mjs";
  const rebase = "/trusted/axiom/scripts/gitlab-rebase-candidate.mjs";
  const { database, dispatch, runs, setLinearState, setScriptExit, advance, store } = await fixture(
    context,
    { WATCHER_GITLAB_REBASE_SCRIPT: rebase },
  );
  reserveGitLabLaunch(database.db, taskId);
  setLinearState("In Review");
  setScriptExit(verifier, 4);
  setScriptExit(rebase, 0);
  await dispatch();
  assert.deepEqual(
    runs.map((run) => run.script),
    [verifier, rebase],
  );
  assert.deepEqual(Object.keys(runs[1].env).sort(), ["AXIOM_GITLAB_GATE_TOKEN_FILE", "PATH"]);
  assert.equal(
    store.countEventsWithBody(taskId, gitLabCandidateRebasedEvent, '{"slot":[1,1],"exitCode":0}'),
    1,
  );
  await dispatch();
  assert.equal(runs.length, 2, "short pause after a rebase");
  advance(11_000);
  setScriptExit(verifier, 0);
  await dispatch();
  assert.deepEqual(runs.at(-1)?.script, verifier, "the rebased head is verified");

  setScriptExit(verifier, 4);
  setScriptExit(rebase, 5);
  advance(11_000);
  await dispatch();
  advance(30_000);
  await dispatch();
  assert.equal(runs.length, 5, "a refused rebase backs off like an unusable run");
});

test("without a rebase script a stale candidate only backs off", async (context) => {
  const { database, dispatch, runs, setLinearState, setExitCode } = await fixture(context);
  reserveGitLabLaunch(database.db, taskId);
  setLinearState("In Review");
  setExitCode(4);
  await dispatch();
  await dispatch();
  assert.equal(runs.length, 1);
});

test("dispatch configuration must name an absolute verifier and the dedicated Linear identity", () => {
  const store = {} as WatcherStore;
  assert.equal(createGitLabVerificationDispatch(store, {}), undefined);
  assert.throws(() =>
    createGitLabVerificationDispatch(store, {
      WATCHER_GITLAB_VERIFIER_SCRIPT: "relative.mjs",
      WATCHER_GITLAB_LINEAR_VERIFY_STATUS: "In Review",
      WATCHER_GITLAB_LINEAR_MIRROR_TEAM: "team-1",
      WATCHER_GITLAB_LINEAR_MIRROR_TOKEN: "lin_api_test",
    }),
  );
});

async function retryFixture(context: TestContext) {
  const { store, database } = await fixture(context);
  const env = {
    WATCHER_GITLAB_INSTANCE: instance,
    WATCHER_GITLAB_VERIFIER_SCRIPT: "/verify",
    WATCHER_GITLAB_REBASE_SCRIPT: "/rebase",
    WATCHER_GITLAB_LINEAR_VERIFY_STATUS: "Review",
    WATCHER_GITLAB_LINEAR_RETRY_STATUS: "Rework",
    WATCHER_GITLAB_LINEAR_MIRROR_TEAM: "T",
    WATCHER_GITLAB_LINEAR_MIRROR_TOKEN: "token",
  };
  let current = "Review";
  const nodes = ["Review", "Rework"].map((id) => ({ id, name: id, type: "started" }));
  const request = (async (_token: string, _query: string, variables: { stateId?: string }) => {
    if (variables.stateId) {
      current = variables.stateId;
      return { issueUpdate: { success: true } };
    }
    return {
      issue: {
        id: "I",
        identifier: "ENG-1",
        state: { id: current, name: current, type: "started" },
        team: { id: "T", states: { nodes } },
      },
    };
  }) as never;
  const comments: string[] = [];
  const mirror = createGitLabLinearMirror(
    store,
    env,
    request,
    () => {},
    async (_, body) => {
      comments.push(body);
      return true;
    },
  )!;
  const base = "a".repeat(40);

  return {
    store,
    database,
    env,
    request,
    comments,
    mirror,
    base,
    setCurrent: (value: string) => {
      current = value;
    },
    getCurrent: () => current,
  };
}

test("failed patch preserves the published base, failed head and work copy", async (context) => {
  const { store, database, comments, mirror, base, setCurrent } = await retryFixture(context);
  reserveGitLabLaunch(database.db, taskId);
  insertTaskEvent(database.db, {
    taskId,
    type: "gitlab_rebase_conflict_rework",
    body: JSON.stringify({ slot: [1, 1], head: "1".repeat(40), files: ["src/a.ts"], base }),
  });
  await mirror();
  comments.length = 0;
  setCurrent("Review");
  reserveGitLabLaunch(database.db, taskId);
  const head = "b".repeat(40);
  store.recordGitLabReceipt({
    instance,
    projectId: 1,
    mrIid: 3,
    target: "main",
    head,
    base,
    policyVersion: "axl-07b-slug-v1",
    taskId,
    verificationId: "failed2",
    generation: 1,
    attempt: 2,
    verification: "failed",
    failure: { expected: "ok", observed: "bad", reproduce: "test" },
  });
  await mirror();
  assert.ok(
    comments[0]?.includes(`diff -ruN .axiom-base-${base} work-g1-a2 > .axiom-patch-g1-a3.diff`),
    comments[0],
  );
  assert.deepEqual(taskState.patchSubmission(store.getGitLabTaskEvents(taskId), 1), { base, head });
  assert.equal(taskState.patchSubmission(store.getGitLabTaskEvents(taskId), 2), undefined);
});

for (const reason of [
  "conflict",
  "unexpected",
  "out-of-scope",
  "invalid",
  "base publication failed",
])
  test("再構成の拒否 " + reason, async (context) => {
    const { store, database, env, request, comments, mirror, base, setCurrent, getCurrent } =
      await retryFixture(context);
    for (let attempt = 1; attempt <= 3; attempt++) {
      assert.equal(reserveGitLabLaunch(database.db, taskId), attempt);
      const requirement = parseGitLabRequirement(
        JSON.parse(store.getGitLabTaskEvents(taskId)[0].body!),
      );
      assert.ok(gitLabLaunchIsCurrent(database.db, requirement, attempt, "f".repeat(40)));
      if (attempt > 1)
        assert.equal(
          gitLabLaunchIsCurrent(database.db, requirement, attempt, "1".repeat(40)),
          false,
        );
      setCurrent("Review");
      const output =
        reason === "invalid"
          ? "conflict"
          : JSON.stringify({
              taskId,
              reason,
              head: String(attempt).repeat(40),
              base,
              files: ["src/a.ts"],
              slot: [1, attempt],
            });
      const dispatch = createGitLabVerificationDispatch(
        store,
        env,
        request,
        async (script) => (script === "/verify" ? 4 : { code: 5, stdout: output }),
        undefined,
        () => {},
      )!;
      await dispatch();
      await dispatch();
      await mirror();
      await mirror();
      const events = store.getGitLabTaskEvents(taskId);
      assert.deepEqual(checkTaskInvariants(events), []);
      const alerts = deriveTaskOpsAlerts(
        { id: taskId, issueIdentifier: "ENG-1", terminal: false },
        store.getEventsOfTypes(taskId, [
          gitLabCandidateRebasedEvent,
          "gitlab_rebase_conflict_rework",
        ]),
        { now: new Date(), stallAfterMs: 100000, nonConcludingDispatchLimit: 3 },
      );
      const retry = reason === "conflict" && attempt < 3;
      assert.equal(
        alerts.some((a) => a.kind === "candidate-rebase-refused"),
        !retry,
      );
      assert.equal(
        events.filter((e) => e.type === "gitlab_rebase_conflict_rework").length,
        comments.length,
      );
      const current = getCurrent();
      if (!retry) {
        assert.equal(current, "Review");
        break;
      }
      assert.equal(gitLabLaunchIsCurrent(database.db, requirement, attempt), false);
      const last = events.findLast((e) => e.type === "gitlab_rebase_conflict_rework")!;
      assert.deepEqual(JSON.parse(last.body!), {
        slot: [1, attempt],
        base,
        files: ["src/a.ts"],
        head: String(attempt).repeat(40),
      });
      assert.equal(
        checkTaskInvariants([...events, { ...last, id: last.id + 100 }]).at(-1)?.invariant,
        "conflict-rework",
      );
      assert.equal(current, "Rework");
      assert.equal(comments.length, attempt);
      assert.match(comments.at(-1)!, /競合/);
      assert.ok(
        comments
          .at(-1)!
          .includes(
            `diff -ruN .axiom-base-${base} work-g1-a${attempt + 1} > .axiom-patch-g1-a${attempt + 1}.diff`,
          ),
      );
      assert.ok(comments.at(-1)!.includes(base) && comments.at(-1)!.includes("src/a.ts"));
    }
  });

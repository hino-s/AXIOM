import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { gitLabVerificationEvent } from "../domain/gitlab-reconciliation.ts";
import { createDatabase } from "../persistence/database.ts";
import { reserveGitLabLaunch } from "../persistence/gitlab-journal.ts";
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

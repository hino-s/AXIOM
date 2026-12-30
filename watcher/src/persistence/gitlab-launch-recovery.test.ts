import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import {
  gitLabLaunchRecoveredEvent,
  gitLabLaunchReservedEvent,
} from "../domain/gitlab-reconciliation.ts";
import { linearTeams } from "../watcher/runner.test-support.ts";
import { createDatabase } from "./database.ts";
import {
  gitLabLaunchIsCurrent,
  maxAutomaticLaunchRecoveries,
  recoverGitLabLaunch,
  reserveGitLabLaunch,
} from "./gitlab-journal.ts";
import { insertTaskEvent } from "./store-helpers.ts";
import { WatcherStore } from "./store.ts";

const taskId = "service-a:ENG-2";
const requirement = {
  kind: "requirement" as const,
  instance: "http://127.0.0.1:8929",
  projectId: 1,
  mrIid: 3,
  target: "main" as const,
  policyVersion: "axl-2-duration-v1",
  taskId,
  generation: 1,
};
const main = "7".repeat(40);
const candidate = "c".repeat(40);

async function fixture(context: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "watcher-gitlab-launch-recovery-"));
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
      running: [{ issue_identifier: "ENG-2", state: "Todo" }],
      retrying: [],
      blocked: [],
    },
  });
  store.recordGitLabRequirement(requirement);
  const afterReboot = (heads: { mergeRequestHead?: string; targetHead?: string } = {}) => ({
    holder: {
      proof: "rebooted" as const,
      bootStartedAt: new Date(Date.now() + 60_000),
      bootId: "boot-2",
    },
    mergeRequestHead: main,
    targetHead: main,
    ...heads,
  });
  const count = (type: string) =>
    store.getGitLabTaskEvents(taskId).filter((event) => event.type === type).length;
  return { database, store, afterReboot, count };
}

test("a launch slot orphaned by a host crash is resumable exactly once", async (context) => {
  const { database, afterReboot, count } = await fixture(context);
  assert.equal(reserveGitLabLaunch(database.db, taskId), 1);
  assert.equal(reserveGitLabLaunch(database.db, taskId), undefined, "the slot is held");

  const result = recoverGitLabLaunch(database.db, taskId, afterReboot());
  assert.equal(result.recovered, true);
  assert.deepEqual(result.recovered && result.slot, [1, 1]);
  assert.equal(
    recoverGitLabLaunch(database.db, taskId, afterReboot()).recovered,
    false,
    "a released reservation cannot be released twice",
  );

  assert.equal(reserveGitLabLaunch(database.db, taskId), 1, "the same attempt resumes");
  assert.equal(reserveGitLabLaunch(database.db, taskId), undefined, "no second concurrent run");
  assert.equal(count(gitLabLaunchReservedEvent), 2);
  assert.equal(count(gitLabLaunchRecoveredEvent), 1);
  assert.equal(gitLabLaunchIsCurrent(database.db, requirement, 1), true);
  assert.equal(gitLabLaunchIsCurrent(database.db, requirement, 2), false);

  // A second crash releases the new reservation once more, and only once.
  const secondBoot = {
    ...afterReboot(),
    holder: {
      proof: "rebooted" as const,
      bootId: "boot-3",
      bootStartedAt: new Date(Date.now() + 120_000),
    },
  };
  assert.equal(recoverGitLabLaunch(database.db, taskId, secondBoot).recovered, true);
  assert.equal(recoverGitLabLaunch(database.db, taskId, secondBoot).recovered, false);
  assert.equal(reserveGitLabLaunch(database.db, taskId), 1);
  assert.equal(reserveGitLabLaunch(database.db, taskId), undefined);
  assert.equal(count(gitLabLaunchRecoveredEvent), 2);
});

test("a reservation from the current boot is never released", async (context) => {
  const { database, afterReboot, count } = await fixture(context);
  reserveGitLabLaunch(database.db, taskId);
  const result = recoverGitLabLaunch(database.db, taskId, {
    ...afterReboot(),
    holder: {
      proof: "rebooted",
      bootId: "boot-1",
      bootStartedAt: new Date(Date.now() - 3_600_000),
    },
  });
  assert.deepEqual(result, {
    recovered: false,
    reason: "reservation was made in the current boot",
  });
  assert.equal(count(gitLabLaunchRecoveredEvent), 0);
  assert.equal(reserveGitLabLaunch(database.db, taskId), undefined);
});

test("a launch that failed in the current boot is released only on an observed stop", async (context) => {
  const { database, afterReboot, count } = await fixture(context);
  reserveGitLabLaunch(database.db, taskId);
  const stopped = (observedAt: Date, detail = "symphony down; no process in workspace") => ({
    ...afterReboot(),
    holder: { proof: "stopped" as const, observedAt, detail },
  });
  assert.equal(
    recoverGitLabLaunch(database.db, taskId, stopped(new Date(Date.now() - 60_000))).recovered,
    false,
    "an observation older than the reservation proves nothing",
  );
  assert.equal(
    recoverGitLabLaunch(database.db, taskId, stopped(new Date(Date.now() + 1_000), " ")).recovered,
    false,
  );
  assert.equal(count(gitLabLaunchRecoveredEvent), 0);
  const result = recoverGitLabLaunch(database.db, taskId, stopped(new Date(Date.now() + 1_000)));
  assert.equal(result.recovered, true);
  assert.equal(reserveGitLabLaunch(database.db, taskId), 1);
  assert.equal(reserveGitLabLaunch(database.db, taskId), undefined);
});

test("a superseded holder releases the slot under the same conditions as an observed stop", async (context) => {
  const { database, afterReboot, count } = await fixture(context);
  reserveGitLabLaunch(database.db, taskId);
  const superseded = (
    observedAt: Date,
    detail = "run a superseded by run b; no process in workspace",
    heads = {},
  ) => ({
    ...afterReboot(heads),
    holder: { proof: "superseded" as const, observedAt, detail },
  });
  assert.equal(
    recoverGitLabLaunch(database.db, taskId, superseded(new Date(Date.now() - 60_000))).recovered,
    false,
  );
  assert.equal(
    recoverGitLabLaunch(database.db, taskId, superseded(new Date(Date.now() + 1_000), ""))
      .recovered,
    false,
  );
  // A submitted candidate is still left to verification.
  assert.deepEqual(
    recoverGitLabLaunch(
      database.db,
      taskId,
      superseded(new Date(Date.now() + 1_000), undefined, { mergeRequestHead: candidate }),
    ),
    { recovered: false, reason: "a candidate was submitted; verify it instead" },
  );
  assert.equal(count(gitLabLaunchRecoveredEvent), 0);
  assert.equal(
    recoverGitLabLaunch(database.db, taskId, superseded(new Date(Date.now() + 1_000))).recovered,
    true,
  );
  assert.equal(reserveGitLabLaunch(database.db, taskId), 1);
  assert.equal(reserveGitLabLaunch(database.db, taskId), undefined);
});

test("automatic (superseded) releases of one attempt are capped; reboot proofs are not", async (context) => {
  const { database, afterReboot, count } = await fixture(context);
  const superseded = () => ({
    ...afterReboot(),
    holder: {
      proof: "superseded" as const,
      observedAt: new Date(Date.now() + 1_000),
      detail: "run superseded",
    },
  });
  reserveGitLabLaunch(database.db, taskId);
  assert.equal(maxAutomaticLaunchRecoveries, 2);
  for (let i = 0; i < maxAutomaticLaunchRecoveries; i++) {
    assert.equal(
      recoverGitLabLaunch(database.db, taskId, superseded()).recovered,
      true,
      `release ${i + 1}`,
    );
    assert.equal(reserveGitLabLaunch(database.db, taskId), 1);
  }
  // A run that keeps ending without a hand-off must not be relaunched forever on the same attempt.
  assert.deepEqual(recoverGitLabLaunch(database.db, taskId, superseded()), {
    recovered: false,
    reason: "automatic recovery budget of this attempt is exhausted",
  });
  assert.equal(count(gitLabLaunchRecoveredEvent), 2);
  // A host reboot is still recovered (it is not a relaunch loop).
  assert.equal(recoverGitLabLaunch(database.db, taskId, afterReboot()).recovered, true);
});

test("a submitted candidate is left to verification instead of a second run", async (context) => {
  const { database, afterReboot, count } = await fixture(context);
  reserveGitLabLaunch(database.db, taskId);
  assert.deepEqual(
    recoverGitLabLaunch(database.db, taskId, afterReboot({ mergeRequestHead: candidate })),
    { recovered: false, reason: "a candidate was submitted; verify it instead" },
  );
  assert.equal(
    recoverGitLabLaunch(database.db, taskId, afterReboot({ mergeRequestHead: "unknown" }))
      .recovered,
    false,
  );
  assert.equal(count(gitLabLaunchRecoveredEvent), 0);
});

test("an attempt with a verification verdict is not recoverable", async (context) => {
  const { database, store, afterReboot } = await fixture(context);
  reserveGitLabLaunch(database.db, taskId);
  store.recordGitLabReceipt({
    instance: requirement.instance,
    projectId: 1,
    mrIid: 3,
    target: "main",
    head: candidate,
    base: main,
    policyVersion: requirement.policyVersion,
    taskId,
    verificationId: "verify-3-1",
    generation: 1,
    attempt: 1,
    verification: "failed",
    failure: { expected: "1000", observed: "0", reproduce: "parseDuration('1s')" },
  });
  const result = recoverGitLabLaunch(database.db, taskId, afterReboot());
  assert.equal(result.recovered, false);
  assert.equal(!result.recovered && result.reason, "attempt already has a verdict");
});

test("an unbound or never-launched task has nothing to recover", async (context) => {
  const { database, afterReboot } = await fixture(context);
  assert.deepEqual(recoverGitLabLaunch(database.db, taskId, afterReboot()), {
    recovered: false,
    reason: "no launch reservation",
  });
  assert.deepEqual(recoverGitLabLaunch(database.db, "service-a:ENG-9", afterReboot()), {
    recovered: false,
    reason: "task state is unbound",
  });
});

test("recovery accepts only the current target or this reservation's base", async (context) => {
  const {
    database: { db },
    store,
    afterReboot,
  } = await fixture(context);
  const moved = "8".repeat(40);
  const refused = { recovered: false, reason: "a candidate was submitted; verify it instead" };
  const recover = (mergeRequestHead: string) =>
    recoverGitLabLaunch(db, taskId, afterReboot({ mergeRequestHead, targetHead: moved }));
  assert.equal(reserveGitLabLaunch(db, taskId, undefined, { generation: 1, targetHead: main }), 1);
  assert.deepEqual(recover(candidate), refused);
  assert.equal(recover(main).recovered, true);
  const old = store
    .getGitLabTaskEvents(taskId)
    .find((event) => event.type === gitLabLaunchReservedEvent)!;

  // Same slot, different reservation. Even a later base row pointing to the old ID is stale.
  assert.equal(reserveGitLabLaunch(db, taskId), 1);
  insertTaskEvent(db, {
    taskId,
    type: "gitlab_launch_base",
    body: JSON.stringify({ launchEventId: old.id, targetHead: main }),
  });
  assert.deepEqual(recover(main), refused);
  assert.equal(recover(moved).recovered, true);
});

test("a stale generation observation is omitted when reserving", async (context) => {
  const {
    database: { db },
    store,
  } = await fixture(context);
  assert.equal(reserveGitLabLaunch(db, taskId, undefined, { generation: 2, targetHead: main }), 1);
  assert.deepEqual(store.getEventsOfTypes(taskId, ["gitlab_launch_base"]), []);
});

test("attempt two cannot recover against attempt one's base", async (context) => {
  const {
    database: { db },
    afterReboot,
  } = await fixture(context);
  assert.equal(reserveGitLabLaunch(db, taskId, undefined, { generation: 1, targetHead: main }), 1);
  insertTaskEvent(db, { taskId, type: gitLabLaunchReservedEvent, body: "[1,2]" });
  assert.deepEqual(recoverGitLabLaunch(db, taskId, afterReboot({ targetHead: candidate })), {
    recovered: false,
    reason: "a candidate was submitted; verify it instead",
  });
});

test("only the earliest base for a reservation authorizes recovery", async (context) => {
  const {
    database: { db },
    store,
    afterReboot,
  } = await fixture(context);
  assert.equal(reserveGitLabLaunch(db, taskId, undefined, { generation: 1, targetHead: main }), 1);
  const launch = store.getEventsOfTypes(taskId, [gitLabLaunchReservedEvent])[0]!;
  insertTaskEvent(db, {
    taskId,
    type: "gitlab_launch_base",
    body: JSON.stringify({ launchEventId: launch.id, targetHead: candidate }),
  });
  const targetHead = "8".repeat(40);
  assert.deepEqual(
    recoverGitLabLaunch(db, taskId, afterReboot({ targetHead, mergeRequestHead: candidate })),
    {
      recovered: false,
      reason: "a candidate was submitted; verify it instead",
    },
  );
  assert.equal(recoverGitLabLaunch(db, taskId, afterReboot({ targetHead })).recovered, true);
});

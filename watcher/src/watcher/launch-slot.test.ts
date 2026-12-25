import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { gitLabLaunchHolderEvent } from "../domain/gitlab-launch-holder.ts";
import { gitLabLaunchRecoveredEvent } from "../domain/gitlab-reconciliation.ts";
import { createDatabase } from "../persistence/database.ts";
import { reserveGitLabLaunch } from "../persistence/gitlab-journal.ts";
import { getTaskEventsOfTypes } from "../persistence/task-event-store.ts";
import { WatcherStore } from "../persistence/store.ts";
import {
  runReworkHook,
  reserveLaunchSlot,
  workspaceProcesses,
  type LaunchContext,
  type ProcReader,
} from "./launch-slot.ts";
import { linearTeams } from "./runner.test-support.ts";

const taskId = "service-a:ENG-2";
const workspace = "/ws/ENG-2";
const main = "7".repeat(40);
const run = (c: string) => c.repeat(32);
const errno = (code: string) => Object.assign(new Error(code), { code });

interface FakeProcess {
  cwd?: string;
  error?: string;
  uid?: number;
  ppid?: number;
  startTicks?: bigint;
  status?: false;
  /** cgroup v2 path; false = unreadable. Default: Symphony's service cgroup. */
  cgroup?: string | false;
}
const delegated = "/user.slice/user-1000.slice";
const symphonyCgroup = `${delegated}/user@1000.service/app.slice/axiom-symphonies.service`;
function fakeProc(processes: Record<number, FakeProcess>): ProcReader {
  return {
    pids: () => Object.keys(processes).map(Number),
    cwd: (pid) => {
      const p = processes[pid];
      if (!p) throw errno("ENOENT");
      if (p.error) throw errno(p.error);
      return p.cwd ?? "/";
    },
    status: (pid) => {
      const p = processes[pid];
      if (!p || p.status === false) return undefined;
      return { uid: p.uid ?? 1000, ppid: p.ppid ?? 1, startTicks: p.startTicks ?? 1n };
    },
    cgroup: (pid) => {
      const p = processes[pid];
      if (!p || p.cgroup === false) return undefined;
      return p.cgroup ?? symphonyCgroup;
    },
  };
}

async function fixture(context: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "watcher-launch-slot-"));
  const database = createDatabase(join(directory, "watcher.db"));
  context.after(async () => {
    database.close();
    await rm(directory, { recursive: true, force: true });
  });
  const store = new WatcherStore(database.db);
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
  store.recordGitLabRequirement({
    kind: "requirement",
    instance: "http://127.0.0.1:8929",
    projectId: 1,
    mrIid: 3,
    target: "main",
    policyVersion: "axl-2-duration-v1",
    taskId,
    generation: 1,
  });
  // Symphony beam 500 (start 5000); root processes 1 (boot) and 900 (after Symphony start, elsewhere).
  const base: Record<number, FakeProcess> = {
    1: { error: "EACCES", uid: 0, startTicks: 1n },
    2: { error: "EACCES", uid: 0, ppid: 0, startTicks: 1n },
    50: { error: "EACCES", uid: 0, ppid: 2, startTicks: 9000n },
    500: { cwd: "/srv", uid: 1000, startTicks: 5000n },
  };
  const ctx = (
    overrides: Partial<LaunchContext> = {},
    processes: Record<number, FakeProcess> = {},
  ): LaunchContext => ({
    taskId,
    workspace,
    bootId: "boot-1",
    runId: run("a"),
    symphony: { pid: 500, startTicks: "5000" },
    chain: new Set([700, 701]),
    delegatedCgroup: delegated,
    hookUid: 1000,
    proc: fakeProc({ ...base, 700: { cwd: workspace }, 701: { cwd: workspace }, ...processes }),
    gitLabHeads: async () => ({ mergeRequestHead: main, targetHead: main }),
    now: () => new Date(Date.now() + 1_000),
    ...overrides,
  });
  const events = (type: string) => getTaskEventsOfTypes(database.db, taskId, [type]);
  return { db: database.db, ctx, events, directory };
}

test("the holder of a reservation is recorded with the run identity", async (context) => {
  const { db, ctx, events } = await fixture(context);
  assert.deepEqual(await reserveLaunchSlot(db, ctx()), { reserved: true, attempt: 1 });
  const [holder] = events(gitLabLaunchHolderEvent);
  assert.deepEqual(JSON.parse(holder!.body!), {
    slot: [1, 1],
    launchEventId: JSON.parse(holder!.body!).launchEventId,
    bootId: "boot-1",
    symphony: { pid: 500, startTicks: "5000" },
    runId: run("a"),
  });
});

test("the next run of the same Symphony releases and re-reserves; the same run does not", async (context) => {
  const { db, ctx, events } = await fixture(context);
  await reserveLaunchSlot(db, ctx());
  const same = await reserveLaunchSlot(db, ctx());
  assert.equal(same.reserved, false);
  const next = await reserveLaunchSlot(db, ctx({ runId: run("b") }));
  assert.equal(next.reserved, true);
  assert.match((next as { recovered: string }).recovered, /superseded by run b+/);
  assert.equal(events(gitLabLaunchRecoveredEvent).length, 1);
  assert.equal(events(gitLabLaunchHolderEvent).length, 2);
});

test("a restarted Symphony releases a slot held by the previous Symphony process", async (context) => {
  const { db, ctx } = await fixture(context);
  await reserveLaunchSlot(db, ctx());
  // Old beam 500 is gone; new beam 600 started later.
  const restarted = ctx(
    { symphony: { pid: 600, startTicks: "8000" }, runId: run("c") },
    { 500: undefined as never, 600: { cwd: "/srv", startTicks: 8000n } },
  );
  const result = await reserveLaunchSlot(db, restarted);
  assert.equal(result.reserved, true, JSON.stringify(result));
  assert.match(
    (result as { recovered: string }).recovered,
    /Symphony process 500 \(start 5000\) .* has exited/,
  );
});

test("an orphan in the workspace, or an unreadable process that may descend from the holder, blocks", async (context) => {
  const { db, ctx } = await fixture(context);
  await reserveLaunchSlot(db, ctx());
  for (const blocker of [
    { cwd: `${workspace}/src` },
    { error: "EACCES", uid: 1000, startTicks: 6000n },
    { error: "EACCES", uid: 0, startTicks: 6000n },
    { error: "EACCES", status: false as const },
  ]) {
    const result = await reserveLaunchSlot(db, ctx({ runId: run("b") }, { 800: blocker }));
    assert.equal(result.reserved, false, String(blocker.cwd ?? blocker.error));
    assert.match((result as { reason: string }).reason, /800/);
  }
  // Processes from before Symphony started (root daemons, the user's sshd-session / sd-pam, which
  // are non-dumpable), kernel threads and other directories do not block.
  const result = await reserveLaunchSlot(
    db,
    ctx(
      { runId: run("b") },
      {
        800: { error: "EACCES", uid: 0, startTicks: 4000n },
        802: { error: "EACCES", uid: 1000, startTicks: 4000n },
        801: { cwd: "/ws/ENG-20" },
      },
    ),
  );
  assert.equal(result.reserved, true, JSON.stringify(result));
});

test("unreadable processes started later block only if they could be in the holder's delegated cgroup tree", async (context) => {
  const { db, ctx } = await fixture(context);
  await reserveLaunchSlot(db, ctx());
  // A descendant of the holder can only be in the user's slice (it may move itself within the
  // delegated user@ subtree; login sessions and cron/at jobs of the user are in the slice too).
  // Unknown placement blocks as before.
  for (const cgroup of [
    `${delegated}/user@1000.service/app.slice/run-u7.scope`,
    `${delegated}/user@1000.service/app.slice/axiom-gitlab.service`,
    `${delegated}/session-7.scope`,
    delegated,
    false as const,
    "/user.slice/../user.slice/user-1000.slice/user@1000.service/x",
    "/../../system.slice/x.service",
  ]) {
    const blocked = await reserveLaunchSlot(
      db,
      ctx({ runId: run("b") }, { 800: { error: "EACCES", uid: 0, startTicks: 6000n, cgroup } }),
    );
    assert.equal(blocked.reserved, false, String(cgroup));
    assert.match((blocked as { reason: string }).reason, /800/);
  }
  // The hook user's own unreadable processes block wherever they are.
  const own = await reserveLaunchSlot(
    db,
    ctx(
      { runId: run("b") },
      {
        800: {
          error: "EACCES",
          uid: 1000,
          startTicks: 6000n,
          cgroup: "/system.slice/crond.service",
        },
      },
    ),
  );
  assert.equal(own.reserved, false);
  // Without a known delegated tree, every unreadable later process blocks.
  const unknownTree = await reserveLaunchSlot(
    db,
    ctx(
      { runId: run("b"), delegatedCgroup: "/" },
      { 800: { error: "EACCES", uid: 0, startTicks: 6000n, cgroup: "/system.slice/a.service" } },
    ),
  );
  assert.equal(unknownTree.reserved, false);
  // Other users' processes started during the run outside the user's slice (root daemons in
  // system.slice, another user's session) do not block.
  const result = await reserveLaunchSlot(
    db,
    ctx(
      { runId: run("b") },
      {
        800: {
          error: "EACCES",
          uid: 0,
          startTicks: 6000n,
          cgroup: "/system.slice/systemd-hostnamed.service",
        },
        801: {
          error: "EACCES",
          uid: 1001,
          startTicks: 6000n,
          cgroup: "/user.slice/user-1001.slice/session-7.scope",
        },
        802: { error: "EACCES", uid: 0, startTicks: 6000n, cgroup: `${delegated}x/y` },
      },
    ),
  );
  assert.equal(result.reserved, true, JSON.stringify(result));
});

test("automatic releases stop after the per-attempt budget", async (context) => {
  const { db, ctx, events } = await fixture(context);
  await reserveLaunchSlot(db, ctx());
  for (const r of ["b", "c"])
    assert.equal((await reserveLaunchSlot(db, ctx({ runId: run(r) }))).reserved, true);
  const exhausted = await reserveLaunchSlot(db, ctx({ runId: run("d") }));
  assert.deepEqual(exhausted, {
    reserved: false,
    reason: "slot held; recovery refused: automatic recovery budget of this attempt is exhausted",
  });
  assert.equal(events(gitLabLaunchRecoveredEvent).length, 2);
});

test("without a run identity, a holder record or GitLab heads nothing is released", async (context) => {
  const { db, ctx, events } = await fixture(context);
  await reserveLaunchSlot(db, ctx({ runId: "" }));
  assert.match(
    (await reserveLaunchSlot(db, ctx({ runId: run("b") }))).reserved ? "" : "held",
    /held/,
  );
  assert.equal(events(gitLabLaunchHolderEvent).length, 0, "no holder record without a run id");
  assert.deepEqual(await reserveLaunchSlot(db, ctx({ runId: run("b") })), {
    reserved: false,
    reason: "slot held by a reservation without a holder record",
  });
  assert.equal((await reserveLaunchSlot(db, ctx({ symphony: undefined }))).reserved, false);
  assert.equal(events(gitLabLaunchRecoveredEvent).length, 0);
});

test("GitLab heads that cannot be read, or a submitted candidate, keep the slot held", async (context) => {
  const { db, ctx, events } = await fixture(context);
  await reserveLaunchSlot(db, ctx());
  assert.equal(
    (await reserveLaunchSlot(db, ctx({ runId: run("b"), gitLabHeads: async () => undefined })))
      .reserved,
    false,
  );
  assert.equal(
    (
      await reserveLaunchSlot(
        db,
        ctx({
          runId: run("b"),
          gitLabHeads: async () => {
            throw new Error("down");
          },
        }),
      )
    ).reserved,
    false,
  );
  // The reason names the cause (AXL-25: a 403 hidden as "could not be read").
  assert.deepEqual(
    await reserveLaunchSlot(
      db,
      ctx({
        runId: run("b"),
        gitLabHeads: async () => {
          throw new Error("GitLab API merge_requests returned 403");
        },
      }),
    ),
    {
      reserved: false,
      reason: "slot held; GitLab heads could not be read: GitLab API merge_requests returned 403",
    },
  );
  const candidate = await reserveLaunchSlot(
    db,
    ctx({
      runId: run("b"),
      gitLabHeads: async () => ({ mergeRequestHead: "c".repeat(40), targetHead: main }),
    }),
  );
  assert.match((candidate as { reason: string }).reason, /a candidate was submitted/);
  assert.equal(events(gitLabLaunchRecoveredEvent).length, 0);
});

test("workspace scan: only vanished processes are skipped without a status check", () => {
  const proc = fakeProc({
    10: { error: "ENOENT" },
    11: { error: "EPERM", uid: 1000 },
    12: { cwd: workspace },
  });
  assert.deepEqual(
    workspaceProcesses(proc, workspace, new Set(), 0n, delegated, 1000).map((p) => p.pid),
    [11, 12],
  );
});

async function conflictFixture(context: TestContext) {
  const setup = await fixture(context);
  const { db, ctx } = setup;
  const store = new WatcherStore(db);
  assert.deepEqual(await reserveLaunchSlot(db, ctx()), { reserved: true, attempt: 1 });
  const head = "b".repeat(40);
  store.addEvent({
    taskId,
    type: "gitlab_rebase_conflict_rework",
    actor: "watcher",
    body: JSON.stringify({ slot: [1, 1], head, base: main, files: ["src/a.ts"] }),
  });
  store.addEvent({
    taskId,
    type: "gitlab_retry_reserved",
    actor: "watcher",
    body: JSON.stringify([1, 2, head]),
  });
  return setup;
}

test("another connection can write within one second during a sleeping reset", async (context) => {
  const { db, ctx, directory } = await conflictFixture(context);
  const other = createDatabase(join(directory, "watcher.db"));
  context.after(() => other.close());
  other.client.pragma("busy_timeout = 900");
  const result = await reserveLaunchSlot(db, ctx(), () => {
    const start = performance.now();
    other.client.exec("BEGIN IMMEDIATE; CREATE TABLE probe(id INTEGER); COMMIT");
    assert.ok(performance.now() - start < 1000);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
  });
  assert.deepEqual(result, { reserved: true, attempt: 2 });
});

test("a competing reservation during reset wins without recovery", async (context) => {
  const { db, ctx, events, directory } = await conflictFixture(context);
  const other = createDatabase(join(directory, "watcher.db"));
  context.after(() => other.close());
  other.client.pragma("busy_timeout = 100");
  const result = await reserveLaunchSlot(db, ctx(), () => {
    assert.equal(reserveGitLabLaunch(other.db, taskId), 2);
  });
  assert.equal(result.reserved, false);
  assert.equal(events("gitlab_launch_reserved").length, 2);
});

test("a new conflict event invalidates the reset even with the same slot and base", async (context) => {
  const { db, ctx, events } = await conflictFixture(context);
  const type = "gitlab_rebase_conflict_rework";
  const result = await reserveLaunchSlot(db, ctx(), () => {
    new WatcherStore(db).addEvent({ taskId, type, actor: "watcher", body: events(type)[0]!.body! });
  });
  assert.equal(result.reserved, false);
  assert.equal(events("gitlab_launch_reserved").length, 1);
});

test("a timed out reset stops the hook child and leaves the slot free", async (context) => {
  const { db, ctx, events, directory } = await conflictFixture(context);
  await assert.rejects(
    reserveLaunchSlot(db, ctx(), (command, _args, options) => {
      assert.equal(options.timeout, 120000);
      runReworkHook(
        command,
        [
          "-e",
          `
 const child=require("node:child_process").spawn("sleep",["10"]);
 require("node:fs").writeFileSync("pid",String(child.pid));
 `,
        ],
        { ...options, cwd: directory, timeout: 500 },
      );
    }),
    /ETIMEDOUT/,
  );
  const pid = Number(readFileSync(join(directory, "pid"), "utf8"));
  await new Promise((resolve) => setTimeout(resolve, 100));
  try {
    assert.match(readFileSync("/proc/" + pid + "/status", "utf8"), /^State:\s+Z/m);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  assert.equal(events("gitlab_launch_reserved").length, 1);
  assert.equal(reserveGitLabLaunch(db, taskId), 2);
});

test("before_run retries a transient rework failure without holding or resetting a live slot", async (context) => {
  const { db, ctx, events } = await conflictFixture(context);
  let calls = 0;
  const beforeRun = () =>
    reserveLaunchSlot(db, ctx({ runId: run("b") }), (command, args, options) => {
      assert.equal(command, process.execPath);
      assert.match(args[0]!, /\/scripts\/gitlab-workspace-hook\.mjs$/);
      assert.deepEqual(args.slice(1), ["rework", main]);
      assert.equal(options.env?.AXIOM_SERVICE, "service-a");
      assert.equal(options.cwd, workspace);
      if (++calls === 1) throw new Error("fetch failed");
    });
  await assert.rejects(beforeRun(), /fetch failed/);
  assert.equal(events("gitlab_launch_reserved").length, 1);
  assert.deepEqual(await beforeRun(), { reserved: true, attempt: 2 });
  assert.equal((await beforeRun()).reserved, false);
  assert.equal(calls, 2);
});

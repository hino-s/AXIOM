import { createDatabase } from "../watcher/src/persistence/database.ts";
import { WatcherStore } from "../watcher/src/persistence/store.ts";
import { linearTeams } from "../watcher/src/watcher/runner.test-support.ts";
import { insertTaskEvent } from "../watcher/src/persistence/store-helpers.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const hook = fileURLToPath(new URL("./gitlab-workspace-hook.mjs", import.meta.url));

// Regression for the 07B crash recovery: a launch that failed before Codex started (or a run cut
// off by a crash) must not publish the interrupted work as a candidate.
function fixture(context) {
  const root = mkdtempSync(join(tmpdir(), "axiom-submit-hook-"));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const policies = join(root, "policies");
  const workspace = join(root, "AXL-2");
  mkdirSync(policies);
  mkdirSync(join(workspace, "src"), { recursive: true });
  writeFileSync(
    join(policies, "AXL-2.json"),
    JSON.stringify({
      id: "axl-2-duration-v1",
      paths: ["src/duration.ts"],
      preservedPaths: [],
      maxBytes: 16384,
      acceptanceCount: 1,
    }),
  );
  writeFileSync(join(root, "implementer.token"), "never-used\n");
  const git = (...args) => execFileSync("git", args, { cwd: workspace, encoding: "utf8" }).trim();
  git("init", "--quiet", "-b", "main");
  git("config", "user.name", "test");
  git("config", "user.email", "test@example.invalid");
  writeFileSync(join(workspace, "src/duration.ts"), "export const seed = 1;\n");
  git("add", ".");
  git("commit", "--quiet", "-m", "seed");
  const seed = git("rev-parse", "HEAD");
  writeFileSync(join(workspace, "src/duration.ts"), "export const partial = 2;\n");

  const path = join(root, "watcher.db");
  const database = createDatabase(path);
  const store = new WatcherStore(database.db);
  store.syncDefinitions(
    [{ name: "axiom-lab", url: "https://watcher.test/state", linearTeam: "workspace-a-eng" }],
    linearTeams(),
  );
  store.replaceSnapshots({
    "axiom-lab": {
      running: [{ issue_identifier: "AXL-2", state: "Rework" }],
      retrying: [],
      blocked: [],
    },
  });
  const binding = {
    kind: "requirement",
    instance: "http://127.0.0.1:8929",
    projectId: 1,
    mrIid: 3,
    target: "main",
    policyVersion: "eng-1-v1",
    taskId: "axiom-lab:AXL-2",
    generation: 1,
  };
  store.recordGitLabRequirement(binding);
  const runId = "a".repeat(32);
  const record = (type, body) =>
    insertTaskEvent(database.db, { taskId: binding.taskId, type, body: JSON.stringify(body) });
  const reserve = (attempt) => {
    const slot = [1, attempt];
    const launch = record("gitlab_launch_reserved", slot);
    record("gitlab_launch_holder", {
      slot,
      launchEventId: launch.id,
      bootId: "boot",
      symphony: { pid: 1, startTicks: "1" },
      runId,
    });
  };
  reserve(1);
  const slot = [1, 1];
  context.after(() => database.close());

  const options = (id) => ({
    cwd: workspace,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      HOME: root,
      AXIOM_WATCHER_DB: path,
      SYMPHONY_RUN_ID: id,
      AXIOM_SERVICE: "axiom-lab",
      AXIOM_GITLAB_INSTANCE: "http://127.0.0.1:8929",
      AXIOM_GITLAB_PROJECT_PATH: "root/trust-boundary-lab-test",
      AXIOM_GITLAB_IMPLEMENTER_TOKEN_FILE: join(root, "implementer.token"),
      AXIOM_POLICY_DIR: policies,
      AXIOM_HANDOFF_STATUS: "In Review",
      // No LINEAR_API_KEY: the ticket state is unobservable, so the hook must fail closed.
    },
  });

  const submit = (id) => execFileSync(process.execPath, [hook, "submit"], options(id));
  return { root, workspace, git, seed, record, reserve, slot, runId, submit, options, binding };
}
test("submit leaves a run that was not handed off untouched in the workspace", async (context) => {
  const { workspace, git, seed, record, slot, runId, submit } = fixture(context);
  for (const id of [undefined, "b".repeat(32)]) {
    await context.test(id ? "reject mismatching ID" : "reject missing ID", () => {
      assert.throws(() => submit(id), /SYMPHONY_RUN_ID.*拒否/);
    });
  }
  const output = submit(runId);
  assert.deepEqual(JSON.parse(output.trim().split("\n").at(-1)), {
    submitted: false,
    identifier: "AXL-2",
    reason: "not handed off",
    state: null,
  });
  await context.test("a new reservation of the same slot invalidates the old holder", () => {
    record("gitlab_launch_recovered", { slot });
    record("gitlab_launch_reserved", slot);
    assert.throws(() => submit(runId), /SYMPHONY_RUN_ID.*拒否/);
  });
  assert.equal(git("rev-parse", "HEAD"), seed, "no candidate commit");
  assert.equal(
    git("status", "--porcelain"),
    "M src/duration.ts",
    "the agent's edits stay unstaged",
  );
  assert.equal(
    readFileSync(join(workspace, "src/duration.ts"), "utf8"),
    "export const partial = 2;\n",
  );
});

test("conflict hook binds patch to slot and rejects target mismatch", async () => {
  const { patchPath } = await import("./verification/conflict.mjs");
  const run = { slot: "[7,4]", target: "main", conflict: { base: "a".repeat(40) } };
  assert.equal(patchPath(run, "main"), join(process.cwd(), ".axiom-patch-g7-a4.diff"));
  assert.throws(() => patchPath(run, "other"), /対象ブランチ/);
});

function divergent(context) {
  const f = fixture(context);
  const { root, workspace, git, options, runId } = f;
  const file = "src/duration.ts";
  git("commit", "-qam", "candidate");
  const head = git("rev-parse", "HEAD");
  git("branch", "lab-axl-2");
  git("checkout", "-q", "-B", "main", "HEAD^");
  writeFileSync(join(workspace, file), "upstream\n");
  git("commit", "-qam", "upstream");
  const base = git("rev-parse", "HEAD");
  const remote = join(root, "remote.git");
  git("clone", "-q", "--bare", ".", remote);
  git("remote", "add", "origin", remote);
  writeFileSync(join(workspace, file), "stale\n");
  const opts = options(runId);
  Object.assign(opts.env, {
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "url." + remote + ".insteadOf",
    GIT_CONFIG_VALUE_0: "http://127.0.0.1:8929/root/trust-boundary-lab-test.git",
    LINEAR_API_KEY: "fixture",
  });
  return { ...f, opts, file, head, base, remote };
}

test("publication failure returns human refusal without files", (context) => {
  const { opts, binding, head, root } = divergent(context);
  opts.env.AXIOM_TICKET_WORKSPACE_ROOT = join(root, "missing");
  assert.throws(
    () =>
      execFileSync(
        process.execPath,
        [join(hook, "../gitlab-rebase-candidate.mjs"), binding.taskId],
        opts,
      ),
    (error) => {
      assert.equal(error.status, 5);
      assert.deepEqual(JSON.parse(error.stdout), {
        taskId: binding.taskId,
        head,
        rebased: false,
        reason: "base publication failed",
      });
      return true;
    },
  );
});

test("failed conflict patch keeps next launch patch-only", (context) => {
  const { opts, record, reserve, head, base, file, workspace, binding, git, remote } =
    divergent(context);
  record("gitlab_rebase_conflict_rework", { slot: [1, 1], head, base, files: [file] });
  const mock =
    'globalThis.fetch=async()=>Response.json({data:{issue:{identifier:"AXL-2",state:{name:"In Review"}}}})';
  const submit = () =>
    JSON.parse(
      execFileSync(
        process.execPath,
        ["--import", "data:text/javascript," + encodeURIComponent(mock), hook, "submit"],
        opts,
      ),
    );
  const patch = (n) =>
    writeFileSync(
      join(workspace, `.axiom-patch-g1-a${n}.diff`),
      `--- a/${file}\n+++ b/${file}\n@@ -1 +1,2 @@\n upstream\n+attempt ${n}\n`,
    );
  reserve(2);
  patch(2);
  const first = submit();
  assert.equal(first.base, base);
  record("gitlab_verification", {
    ...binding,
    verification: "failed",
    verificationId: "failed2",
    attempt: 2,
    head: first.head,
    base,
    failure: { expected: "ok", observed: "bad", reproduce: "test" },
  });
  reserve(3);
  assert.throws(submit, /提出を拒否.*パッチ/);
  assert.equal(git("-C", remote, "rev-parse", "lab-axl-2"), first.head);
  patch(3);
  const next = submit();
  assert.equal(git("-C", remote, "rev-parse", next.head + "^"), base);
  assert.equal(git("-C", remote, "show", "lab-axl-2:" + file), "upstream\nattempt 3");
});

function submission(context, upstream = "first", paths = ["src/duration.ts", "other"]) {
  const { root, workspace, git, options, runId } = fixture(context);
  const file = "src/duration.ts";
  const write = (name, content) => writeFileSync(join(workspace, name), content);
  const lines = (first, last) => [first, "middle", "separator", last, ""].join("\n");
  write(file, lines("first", "last"));
  write("other", "original");
  write("outside", "untouched");
  git("add", ".");
  git("commit", "-qm", "initial");
  const mergeBase = git("rev-parse", "HEAD");
  git("branch", "lab-axl-2");
  if (upstream !== "first") {
    write(file, lines(upstream, "last"));
    git("commit", "-qam", "sibling");
  }
  const base = git("rev-parse", "HEAD");
  const remote = join(root, "remote.git");
  git("clone", "-q", "--bare", ".", remote);
  git("remote", "add", "origin", remote);
  git("checkout", "-q", "--detach", mergeBase);
  const policy = join(root, "policies/AXL-2.json");
  writeFileSync(policy, JSON.stringify({ ...JSON.parse(readFileSync(policy, "utf8")), paths }));
  const opts = options(runId);
  Object.assign(opts.env, { TMPDIR: root, LINEAR_API_KEY: "fixture" });
  const mock =
    'globalThis.fetch=async()=>Response.json({data:{issue:{identifier:"AXL-2",state:{name:"In Review"}}}})';
  const submit = () =>
    JSON.parse(
      execFileSync(
        process.execPath,
        ["--import", "data:text/javascript," + encodeURIComponent(mock), hook, "submit"],
        opts,
      ),
    );
  const pushed = () => git("--git-dir", remote, "rev-parse", "lab-axl-2");
  return { git, file, write, lines, base, mergeBase, submit, pushed, workspace };
}

test("submit preserves sibling additions alongside two agent edits", (context) => {
  const { git, file, write, lines, base, submit, pushed } = submission(context, "first\nsibling");
  write(file, lines("first", "agent"));
  write("other", "edited");
  const { head } = submit();
  assert.equal(pushed(), head);
  assert.equal(git("rev-parse", "HEAD^"), base);
  assert.equal(git("show", "HEAD:" + file), lines("first\nsibling", "agent").trim());
  assert.equal(git("show", "HEAD:other"), "edited");
  assert.equal(git("status", "--porcelain"), "");
  assert.equal(submit().reason, "unchanged");
});

test("overlapping changes fail without publication or index changes", (context) => {
  const { git, file, write, lines, base, mergeBase, submit, pushed } = submission(
    context,
    "sibling",
  );
  write(file, lines("agent", "last"));
  git("add", file);
  const index = git("write-tree");
  assert.throws(submit, (error) => {
    assert.equal(error.status, 1);
    assert.deepEqual(JSON.parse(error.stdout), {
      submitted: false,
      identifier: "AXL-2",
      reason: "stale-base conflict",
      base,
      mergeBase,
      files: [file],
    });
    return true;
  });
  assert.equal(pushed(), mergeBase);
  assert.equal(git("rev-parse", "HEAD"), mergeBase);
  assert.equal(git("write-tree"), index);
});

test("current base matches direct staging including deletion and ignores outside edits", (context) => {
  const { git, file, write, workspace, submit } = submission(context);
  write(file, "replacement");
  rmSync(join(workspace, "other"));
  write("outside", "ignored");
  git("add", "--", file, "other");
  const expected = git("write-tree");
  git("add", "outside");
  submit();
  assert.equal(git("rev-parse", "HEAD^{tree}"), expected);
  assert.equal(git("write-tree"), expected);
});

test("later attempt includes previous candidate and sibling changes", (context) => {
  const { git, file, write, lines, base, submit } = submission(context, "sibling");
  write("other", "previous");
  git("commit", "-qam", "previous candidate");
  write(file, lines("first", "new"));
  submit();
  assert.equal(git("rev-parse", "HEAD^"), base);
  assert.equal(git("show", "HEAD:other"), "previous");
  assert.equal(git("show", "HEAD:" + file), lines("sibling", "new").trim());
});

test("unrelated workspace history cannot publish", (context) => {
  const { git, submit, pushed, mergeBase } = submission(context);
  const unrelated = git("commit-tree", "HEAD^{tree}", "-m", "unrelated");
  git("reset", "--quiet", unrelated);
  assert.throws(submit, (error) => error.status !== 0 && error.stderr.includes("共通祖先"));
  assert.equal(pushed(), mergeBase);
  assert.equal(git("rev-parse", "HEAD"), unrelated);
});

test("upstream rename cannot redirect edits outside policy", (context) => {
  const { git, file, write, submit, pushed, mergeBase } = submission(context);
  git("mv", file, "renamed");
  git("commit", "-qm", "rename");
  git("push", "-q", "origin", "HEAD:main");
  git("checkout", "-q", mergeBase);
  write(file, "agent\n");
  assert.throws(submit, (error) => error.status !== 0 && error.stderr.includes("許可範囲外"));
  assert.equal(pushed(), mergeBase);
});

test("submit recognizes a fresh journal reservation with launch base evidence", async (context) => {
  const { reserveGitLabLaunch } = await import("../watcher/src/persistence/gitlab-journal.ts");
  const { root, record, slot, binding, seed, submit } = fixture(context);
  record("gitlab_launch_recovered", { slot });
  const database = createDatabase(join(root, "watcher.db"));
  const runId = "b".repeat(32);
  try {
    assert.equal(
      reserveGitLabLaunch(
        database.db,
        binding.taskId,
        {
          bootId: "boot",
          symphony: { pid: 2, startTicks: "2" },
          runId,
        },
        { generation: 1, targetHead: seed },
      ),
      1,
    );
    const store = new WatcherStore(database.db);
    const launch = store.getEventsOfTypes(binding.taskId, ["gitlab_launch_reserved"]).at(-1);
    assert.deepEqual(
      store
        .getEventsOfTypes(binding.taskId, ["gitlab_launch_base"])
        .map((row) => JSON.parse(row.body)),
      [{ launchEventId: launch.id, targetHead: seed }],
    );
  } finally {
    database.close();
  }
  assert.equal(JSON.parse(submit(runId).trim().split("\n").at(-1)).reason, "not handed off");
});

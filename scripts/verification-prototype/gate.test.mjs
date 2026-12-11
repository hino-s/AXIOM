import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createGate } from "./gate.mjs";

const correct = '{"0+0":0,"0+1":1,"1+0":1,"1+1":2}';
const incorrect = correct.replace('"1+1":2', '"1+1":7');

function fixture(context) {
  const repository = mkdtempSync(join(tmpdir(), "orchestrators-verification-"));
  context.after(() => rmSync(repository, { recursive: true, force: true }));
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !/^GIT_/i.test(name)),
  );
  Object.assign(env, {
    GIT_CONFIG_GLOBAL: join(repository, "unused-global-config"),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_DATE: "2020-01-01T00:00:00Z",
    GIT_COMMITTER_DATE: "2020-01-01T00:00:00Z",
  });

  function git(args, input) {
    return execFileSync(
      "git",
      [
        "-C",
        repository,
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.invalid",
        ...args,
      ],
      { env, input, encoding: "utf8", timeout: 5_000 },
    ).trim();
  }

  git([
    "init",
    "--bare",
    "--quiet",
    "--template=",
    "--object-format=sha1",
    "--initial-branch=main",
  ]);

  function revision(message, table, parent, { protectedFile = "rules\n", mode = "100644" } = {}) {
    const tableSha = git(["hash-object", "-w", "--stdin"], table);
    const rulesSha = git(["hash-object", "-w", "--stdin"], protectedFile);
    const tree = git(
      ["mktree"],
      `${mode} blob ${tableSha}\tcalculator.json\n100644 blob ${rulesSha}\trules.txt\n`,
    );
    const parents = parent ? ["-p", parent] : [];
    return git(["commit-tree", tree, ...parents, "-m", message]);
  }

  const base = revision("initial", incorrect);
  git(["update-ref", "refs/heads/main", base]);
  return {
    base,
    repository,
    revision,
    gate: createGate(repository, ["LAB-1", "LAB-2"]),
    head: () => git(["rev-parse", "refs/heads/main"]),
  };
}

test("blocks a failing commit and accepts a corrected revision within budget", (context) => {
  const { base, revision, gate, head } = fixture(context);
  const bad = revision("bad", incorrect.replace(":7", ":8"), base);
  const fixed = revision("corrected", correct, base);

  const failed = gate.submit("LAB-1", bad);
  assert.deepEqual(failed, {
    state: "retry",
    attempted: true,
    evidence: {
      policy: "calculator-table-v1",
      taskId: "LAB-1",
      attempt: 1,
      commit: bad,
      base,
      verification: "behavior-mismatch",
      publication: "withheld",
    },
  });
  assert.equal(head(), base);
  assert.deepEqual(gate.submit("LAB-1", bad), { ...failed, attempted: false });

  const passed = gate.submit("LAB-1", fixed);
  assert.deepEqual(passed, {
    state: "done",
    attempted: true,
    evidence: {
      ...failed.evidence,
      attempt: 2,
      commit: fixed,
      verification: "passed",
      publication: "fast-forwarded",
    },
  });
  assert.equal(head(), fixed);
  assert.deepEqual(gate.submit("LAB-1", fixed), { ...passed, attempted: false });
  context.diagnostic(JSON.stringify([failed, passed]));
});

test("isolates an exhausted task while an independent task can finish", (context) => {
  const { base, revision, gate, head } = fixture(context);
  const bad = revision("bad", incorrect.replace(":7", ":8"), base);
  const malformed = revision("malformed", "?", base);
  const good = revision("valid", correct, base);

  assert.equal(gate.submit("LAB-1", bad).state, "retry");
  const isolated = gate.submit("LAB-1", malformed);
  assert.equal(isolated.state, "isolated");
  assert.equal(isolated.evidence.attempt, 2);
  assert.equal(isolated.evidence.verification, "invalid-table");
  assert.deepEqual(gate.submit("LAB-1", good), {
    state: "isolated",
    attempted: false,
    evidence: null,
  });
  assert.equal(head(), base);

  const independent = gate.submit("LAB-2", good);
  assert.equal(independent.state, "done");
  assert.equal(independent.evidence.attempt, 1);
  assert.equal(head(), good);
  context.diagnostic(JSON.stringify([isolated, independent]));
});

test("rejects changes outside the allowlist and disallows executable blobs", (context) => {
  const { base, revision, gate, head } = fixture(context);
  const outsideScope = revision("changed rules", correct, base, { protectedFile: "changed\n" });
  const executable = revision("changed mode", correct, base, { mode: "100755" });

  assert.equal(gate.submit("LAB-1", outsideScope).evidence.verification, "out-of-scope");
  assert.equal(gate.submit("LAB-1", executable).evidence.verification, "invalid-table");
  assert.equal(head(), base);
});

test("rejects a stale base after another task advances the target", (context) => {
  const { base, revision, gate, head } = fixture(context);
  const first = revision("first", correct, base);
  const stale = revision("stale", correct, base);
  assert.equal(gate.submit("LAB-1", first).state, "done");
  const rejected = gate.submit("LAB-2", stale);
  assert.equal(rejected.state, "retry");
  assert.equal(rejected.evidence.base, first);
  assert.equal(rejected.evidence.verification, "unexpected-parent");
  assert.equal(head(), first);
});

test("a passing verification alone cannot mark a task done when publication fails", (context) => {
  const { repository, base, revision, gate, head } = fixture(context);
  const correctCommit = revision("pass with blocked ref", correct, base);
  writeFileSync(join(repository, "refs", "heads", "main.lock"), "");

  const result = gate.submit("LAB-1", correctCommit);
  assert.equal(result.state, "retry");
  assert.equal(result.evidence.verification, "passed");
  assert.equal(result.evidence.publication, "ref-update-failed");
  assert.equal(head(), base);
});

test("only the registered task and full commit ID are accepted as proposal inputs", (context) => {
  const { base, revision, gate, head } = fixture(context);
  const bad = revision("bad", incorrect.replace(":7", ":8"), base);
  assert.throws(() => gate.submit("NEW-1", bad), /registered fixture task/);
  assert.throws(() => gate.submit("LAB-1", { commit: bad, verification: "passed" }), /full SHA-1/);
  assert.throws(() => gate.submit("LAB-1", "refs/heads/main"), /full SHA-1/);
  assert.throws(() => gate.submit("LAB-1", `${bad}\n`), /full SHA-1/);
  const result = gate.submit("LAB-1", bad);
  assert.equal(result.evidence.attempt, 1);
  assert.equal(result.evidence.verification, "behavior-mismatch");
  assert.equal(head(), base);
});

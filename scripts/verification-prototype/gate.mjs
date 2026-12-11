import { spawnSync } from "node:child_process";
import { join } from "node:path";

const policy = "calculator-table-v1";
const maxAttempts = 2;
const allowedFile = "calculator.json";
const expected = { "0+0": 0, "0+1": 1, "1+0": 1, "1+1": 2 };
const target = "refs/heads/main";

export function createGate(repository, taskIds) {
  const tasks = new Map();
  for (const taskId of taskIds) {
    tasks.set(taskId, { attempts: new Map(), state: "retry" });
  }
  const gitEnv = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !/^GIT_/i.test(name)),
  );
  gitEnv.GIT_CONFIG_GLOBAL = join(repository, "unused-global-config");
  gitEnv.GIT_CONFIG_NOSYSTEM = "1";
  gitEnv.GIT_NO_REPLACE_OBJECTS = "1";

  function git(...args) {
    const result = spawnSync("git", ["--git-dir", repository, ...args], {
      env: gitEnv,
      encoding: "utf8",
      timeout: 5_000,
      maxBuffer: 64 * 1024,
    });
    if (result.error || result.status !== 0) throw new Error("git command failed");
    return result.stdout;
  }

  function verify(base, commit) {
    // One parent at the observed target gives this experiment fast-forward semantics.
    if (git("rev-list", "--parents", "-n", "1", commit).trim() !== `${commit} ${base}`) {
      return "unexpected-parent";
    }
    const files = git(
      "diff-tree",
      "--no-commit-id",
      "--no-renames",
      "--name-only",
      "-r",
      "-z",
      base,
      commit,
    );
    if (files !== `${allowedFile}\0`) return "out-of-scope";

    const entry = git("ls-tree", "-z", commit, "--", allowedFile);
    const blob = /^100644 blob ([0-9a-f]{40})\tcalculator\.json\0$/.exec(entry)?.[1];
    if (!blob || Number(git("cat-file", "-s", blob)) > 1024) return "invalid-table";

    let table;
    try {
      table = JSON.parse(git("cat-file", "blob", blob));
    } catch (error) {
      if (error instanceof SyntaxError) return "invalid-table";
      throw error;
    }
    const cases = Object.entries(expected);
    if (
      !table ||
      typeof table !== "object" ||
      Object.keys(table).length !== cases.length ||
      !cases.every(([input, output]) => Object.hasOwn(table, input) && table[input] === output)
    ) {
      return "behavior-mismatch";
    }
    return "passed";
  }

  return {
    submit(taskId, commit) {
      const task = tasks.get(taskId);
      if (!task) throw new TypeError("expected a registered fixture task");
      if (typeof commit !== "string" || commit.length !== 40 || /[^0-9a-f]/.test(commit)) {
        throw new TypeError("expected a full SHA-1 commit ID");
      }

      const previous = task.attempts.get(commit);
      if (previous || task.state !== "retry") {
        return { state: task.state, attempted: false, evidence: previous ?? null };
      }

      let base = null;
      let verification = "git-error";
      let publication = "withheld";
      try {
        base = git("rev-parse", "--verify", target).trim();
        verification = verify(base, commit);
        if (verification === "passed") {
          publication = "ref-update-failed";
          // Compare and swap so a result against an older base cannot update main.
          git("update-ref", "--no-deref", target, commit, base);
          publication = "fast-forwarded";
        }
      } catch {
        // Repository and ref failures fail closed and consume only this task's budget.
      }

      const attempt = task.attempts.size + 1;
      const evidence = Object.freeze({
        policy,
        taskId,
        attempt,
        commit,
        base,
        verification,
        publication,
      });
      task.attempts.set(commit, evidence);
      if (publication === "fast-forwarded") task.state = "done";
      else if (attempt === maxAttempts) task.state = "isolated";
      return { state: task.state, attempted: true, evidence };
    },
  };
}

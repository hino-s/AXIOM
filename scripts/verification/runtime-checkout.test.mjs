import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { runtimeCheckoutProblem } from "./runtime-checkout.mjs";

// A runtime checkout cloned from a reviewed origin, like ~/axiom from the shared GitLab.
function repo(context) {
  const base = mkdtempSync(join(tmpdir(), "axiom-runtime-"));
  context.after(() => rmSync(base, { recursive: true, force: true }));
  const origin = join(base, "origin");
  const root = join(base, "runtime");
  const run = (cwd, ...args) =>
    execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
  mkdirSync(origin);
  run(origin, "init", "--quiet", "--initial-branch=main");
  writeFileSync(join(origin, ".gitignore"), "node_modules/\n");
  writeFileSync(join(origin, "verifier.mjs"), "export {};\n");
  run(origin, "add", ".");
  run(origin, "-c", "user.name=t", "-c", "user.email=t@l", "commit", "--quiet", "-m", "c");
  execFileSync("git", ["clone", "--quiet", origin, root]);
  return { root, git: (...args) => run(root, ...args) };
}

test("clean main at origin/main may verify; ignored files do not count", (context) => {
  const { root } = repo(context);
  mkdirSync(join(root, "node_modules"));
  writeFileSync(join(root, "node_modules/x.js"), "");
  assert.equal(runtimeCheckoutProblem(root), undefined);
});

test("a feature branch, a detached HEAD, a local commit, an edit or an untracked file may not verify", (context) => {
  const { root, git } = repo(context);
  git("checkout", "--quiet", "-b", "feature");
  assert.match(runtimeCheckoutProblem(root), /branch feature/);
  git("checkout", "--quiet", "--detach");
  assert.match(runtimeCheckoutProblem(root), /detached/);
  git("checkout", "--quiet", "main");
  writeFileSync(join(root, "verifier.mjs"), "export const weakened = true;\n");
  assert.match(runtimeCheckoutProblem(root), /uncommitted changes: M verifier\.mjs/);
  git("-c", "user.name=t", "-c", "user.email=t@l", "commit", "--quiet", "-am", "unreviewed");
  assert.match(runtimeCheckoutProblem(root), /HEAD is not origin\/main/);
  git("reset", "--quiet", "--hard", "origin/main");
  writeFileSync(join(root, "extra.mjs"), "");
  assert.match(runtimeCheckoutProblem(root), /uncommitted changes: \?\? extra\.mjs/);
});

test("GIT_DIR in the environment cannot redirect the check", (context) => {
  const { root, git } = repo(context);
  git("checkout", "--quiet", "-b", "feature");
  const clean = repo(context);
  const previous = process.env.GIT_DIR;
  process.env.GIT_DIR = join(clean.root, ".git");
  try {
    assert.match(runtimeCheckoutProblem(root), /branch feature/);
  } finally {
    if (previous === undefined) delete process.env.GIT_DIR;
    else process.env.GIT_DIR = previous;
  }
});

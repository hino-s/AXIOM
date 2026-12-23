import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { runtimeCheckoutProblem } from "./runtime-checkout.mjs";

function repo(context) {
  const root = mkdtempSync(join(tmpdir(), "axiom-runtime-"));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();
  git("init", "--quiet", "--initial-branch=main");
  writeFileSync(join(root, ".gitignore"), "node_modules/\n");
  writeFileSync(join(root, "verifier.mjs"), "export {};\n");
  git("add", ".");
  git("-c", "user.name=t", "-c", "user.email=t@l", "commit", "--quiet", "-m", "c");
  return { root, git };
}

test("clean main may verify; ignored files do not count", (context) => {
  const { root } = repo(context);
  execFileSync("mkdir", ["-p", join(root, "node_modules")]);
  writeFileSync(join(root, "node_modules/x.js"), "");
  assert.equal(runtimeCheckoutProblem(root), undefined);
});

test("a feature branch, a detached HEAD, an edit or an untracked file may not verify", (context) => {
  const { root, git } = repo(context);
  git("checkout", "--quiet", "-b", "feature");
  assert.match(runtimeCheckoutProblem(root), /branch feature/);
  git("checkout", "--quiet", "--detach");
  assert.match(runtimeCheckoutProblem(root), /detached/);
  git("checkout", "--quiet", "main");
  writeFileSync(join(root, "verifier.mjs"), "export const weakened = true;\n");
  assert.match(runtimeCheckoutProblem(root), /uncommitted changes: M verifier\.mjs/);
  git("checkout", "--quiet", "--", "verifier.mjs");
  writeFileSync(join(root, "extra.mjs"), "");
  assert.match(runtimeCheckoutProblem(root), /uncommitted changes: \?\? extra\.mjs/);
});

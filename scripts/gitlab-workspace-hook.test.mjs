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
test("submit leaves a run that was not handed off untouched in the workspace", (context) => {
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

  const output = execFileSync(process.execPath, [hook, "submit"], {
    cwd: workspace,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      HOME: root,
      AXIOM_SERVICE: "axiom-lab",
      AXIOM_GITLAB_INSTANCE: "http://127.0.0.1:8929",
      AXIOM_GITLAB_PROJECT_PATH: "root/trust-boundary-lab-test",
      AXIOM_GITLAB_IMPLEMENTER_TOKEN_FILE: join(root, "implementer.token"),
      AXIOM_POLICY_DIR: policies,
      AXIOM_HANDOFF_STATUS: "In Review",
      // No LINEAR_API_KEY: the ticket state is unobservable, so the hook must fail closed.
    },
  });
  assert.deepEqual(JSON.parse(output.trim().split("\n").at(-1)), {
    submitted: false,
    identifier: "AXL-2",
    reason: "not handed off",
    state: null,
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
